import type { Book, FiledPiece, IntakeFault } from "../wire/book.js";
import type { Span } from "../wire/frame.js";
import type { Catalog, Loan, ObjectPolicy } from "../catalog/loans.js";
import { canonical, order } from "../catalog/schema.js";
import type { MassAgreement } from "../wire/weighing.js";
import { ReceiptIndex, type Decision } from "./receipts.js";
import { agreedMasses, type AgreementDecision } from "./agreements.js";

type ObjectState = "accepted" | "absent" | "wrong_crate" | "seal" | "mass" | "condition" | "capacity" |
  "unweighed" | "unclear" | "conflicted";
interface ObjectFinding {
  object: string;
  state: ObjectState;
  reason?: string;
  crate: string;
  span?: Span;
  observedMass?: number;
  agreedMass?: number;
  tolerance?: number;
  basis?: "catalog" | "weighing";
  revision?: number;
  agreement?: string;
  seal?: string;
  agreementSpan?: Span;
  sealSpan?: Span;
}
interface CrateFinding {
  crate: string;
  total: number;
  inspection: Decision;
}
export interface Handoff {
  book: string;
  lender: string;
  receiver: string;
  received?: number;
  proof?: string;
  source?: Span;
  state: "ready" | "not_received" | "late" | "duplicate_conflict" | "objects_held" | "receipts_held";
  items: ObjectFinding[];
  crates: CrateFinding[];
  unlisted: FiledPiece[];
}

function byBook(books: readonly Book[], cutoff: number) {
  const index = new Map<string, Book[]>();
  for (const item of books.filter(book => book.received <= cutoff)) {
    const key = item.lender + "/" + item.book;
    const entries = index.get(key) ?? [];
    entries.push(item);
    index.set(key, entries);
  }
  return index;
}

function stableSources(a: Book, b: Book) {
  return a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start;
}

function checkPiece(
  policy: ObjectPolicy, piece: FiledPiece | undefined, catalog: Catalog,
  totals: Map<string, number>, agreement: AgreementDecision,
): ObjectFinding {
  const base = { object: policy.object, crate: policy.crate };
  const provenance = {
    ...(agreement.state === "weighed" ? {
      agreedMass: agreement.basis!.mass, tolerance: agreement.basis!.tolerance, basis: "weighing" as const,
      revision: agreement.revision, agreement: agreement.agreement, seal: agreement.seal,
      agreementSpan: agreement.span, sealSpan: agreement.sealSpan,
    } : agreement.state === "signed" ? {
      agreedMass: agreement.basis!.mass, tolerance: agreement.basis!.tolerance, basis: "catalog" as const,
      revision: 0,
    } : {
      revision: agreement.revision, agreement: agreement.agreement, seal: agreement.seal,
      agreementSpan: agreement.span, sealSpan: agreement.sealSpan,
    }),
  };
  if (!piece) {
    return { ...base, ...provenance, state: "absent" };
  }
  const crate = catalog.crates.get(policy.crate)!;
  let state: ObjectState = "accepted";
  let reason: string | undefined;
  if (piece.crate !== policy.crate) {
    state = "wrong_crate";
  } else if (piece.seal !== crate.seal) {
    state = "seal";
  } else if (agreement.state === "conflicted") {
    state = "conflicted";
    reason = agreement.reason;
  } else if (agreement.state === "unclear") {
    state = "unclear";
    reason = agreement.reason;
  } else if (!agreement.basis) {
    state = "unweighed";
    reason = agreement.reason;
  } else if (Math.abs(piece.mass - agreement.basis.mass) > agreement.basis.tolerance) {
    state = "mass";
    reason = "outside_agreed_tolerance";
  } else if (piece.condition !== "clear") {
    state = "condition";
  } else if ((totals.get(piece.crate) ?? 0) > crate.capacity) {
    state = "capacity";
  }
  return { ...base, ...provenance, state, reason, span: piece.span, observedMass: piece.mass };
}

function auditLoan(loan: Loan, books: Book[], catalog: Catalog, receipts: ReceiptIndex,
  statements: readonly MassAgreement[]): { handoff: Handoff; agreements: AgreementDecision[] } {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  const masses = agreedMasses(loan, statements);
  const agreements = [...masses.values()];
  if (books.length === 0) {
    return { handoff: { ...base, state: "not_received" }, agreements };
  }
  const [first, ...copies] = books.sort(stableSources);
  if (copies.some(copy => canonical([copy.received, copy.proof]) !== canonical([first.received, first.proof]))) {
    return { handoff: { ...base, state: "duplicate_conflict" }, agreements };
  }
  const origin = { received: first.received, proof: first.proof, source: first.span };
  if (first.received < loan.window.from || first.received >= loan.window.to) {
    return { handoff: { ...base, ...origin, state: "late" }, agreements };
  }
  const index = new Map(first.pieces.map(piece => [piece.object, piece]));
  const expected = new Set(loan.pieces.map(piece => piece.object));
  const totals = new Map<string, number>();
  for (const piece of first.pieces) {
    totals.set(piece.crate, (totals.get(piece.crate) ?? 0) + piece.mass);
  }
  const items = loan.pieces.map(policy => checkPiece(policy, index.get(policy.object), catalog, totals,
    masses.get(policy.object)!));
  const crates = [...new Set(loan.pieces.map(piece => piece.crate))].sort(order).map(crate => ({
    crate, total: totals.get(crate) ?? 0,
    inspection: receipts.check(loan.book, crate, catalog.crates.get(crate)!.seal, loan.receiver, first.proof, first.received),
  }));
  const unlisted = first.pieces.filter(piece => !expected.has(piece.object));
  const state = items.some(piece => piece.state !== "accepted") || unlisted.length ? "objects_held"
    : crates.some(crate => crate.inspection.state !== "confirmed") ? "receipts_held"
    : "ready";
  return { handoff: { ...base, ...origin, state, items, crates, unlisted }, agreements };
}

function publicAgreement(statement: MassAgreement) {
  return {
    book: statement.book, lender: statement.lender, agreement: statement.agreement,
    revision: statement.revision, supersedes: statement.supersedes, parts: statement.parts,
    state: statement.state, reason: statement.reason, received: statement.received,
    seal: statement.seal, sealSpan: statement.sealSpan,
    clauses: statement.lines.map(item => ({ part: item.part, object: item.object, crate: item.crate,
      mass: item.mass, tolerance: item.tolerance, received: item.received, span: item.span })),
    ...(statement.chosen ? { chosen: statement.chosen.map(item => item.digest) } : {}),
  };
}

export function inspect(
  catalog: Catalog, books: readonly Book[], receipts: ReceiptIndex, cutoff: number,
  faults: IntakeFault[], statements: readonly MassAgreement[] = [],
) {
  const index = byBook(books, cutoff);
  const agreements: ReturnType<typeof publicAgreement>[] = [];
  const bySection: Record<string, AgreementDecision[]> = {};
  const claimed = new Set<string>();
  const checked = [...catalog.loans.values()].sort((a, b) => order(a.book, b.book)).map(loan => {
    const key = loan.lender + "/" + loan.book;
    const matches = index.get(key) ?? [];
    index.delete(key);
    const result = auditLoan(loan, matches, catalog, receipts, statements);
    bySection[loan.book] = result.agreements;
    for (const statement of statements.filter(item =>
      item.book === loan.book && item.lender === loan.lender)) {
      claimed.add(statement.lender + "/" + statement.book + "/" + statement.agreement + "/" + statement.revision);
      agreements.push(publicAgreement(statement));
    }
    return result.handoff;
  });
  // A statement naming an unknown book or a different lender is still shown,
  // but it is clearly not attached to any loan and cannot supply a mass.
  for (const statement of statements) {
    const token = statement.lender + "/" + statement.book + "/" + statement.agreement + "/" + statement.revision;
    if (!claimed.has(token)) {
      agreements.push(publicAgreement(statement));
    }
  }
  const other = [...index.values()].flat().sort(stableSources).map(book => ({
    book: book.book, lender: book.lender, proof: book.proof, span: book.span,
  }));
  agreements.sort((a, b) => order(a.book, b.book) || order(a.agreement, b.agreement) || a.revision - b.revision);
  return { checked, other, faults, agreements, massBasis: bySection };
}
