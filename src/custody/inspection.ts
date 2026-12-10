import type { Book, FiledPiece, IntakeFault } from "../wire/book.js";
import type { Span } from "../wire/frame.js";
import type { Catalog, Loan } from "../catalog/loans.js";
import { canonical, order } from "../catalog/schema.js";
import type { AdvisoryIndex, Agreement } from "./advisories.js";
import { ReceiptIndex, type Decision } from "./receipts.js";

type ObjectState = "accepted" | "absent" | "wrong_crate" | "seal" | "mass" | "condition" | "capacity" | "basis";
interface ObjectFinding {
  object: string;
  state: ObjectState;
  crate: string;
  span?: Span;
  observedMass?: number;
  agreement?: Agreement;
  disputed?: string[];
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

interface EffectivePolicy {
  crate: string;
  mass: number;
  tolerance: number;
}

interface Effective {
  policy?: EffectivePolicy;
  agreement?: Agreement;
  disputed?: string[];
  crate: string;
}

function checkObject(object: string, effective: Effective, piece: FiledPiece | undefined,
  catalog: Catalog, totals: Map<string, number>): ObjectFinding {
  const base = { object, crate: effective.crate,
    ...(effective.agreement ? { agreement: effective.agreement } : {}),
    ...(effective.disputed ? { disputed: effective.disputed } : {}) };
  if (!piece) {
    return { ...base, state: "absent" };
  }
  const found = { ...base, span: piece.span, observedMass: piece.mass };
  const policy = effective.policy;
  if (!policy) {
    return { ...found, state: "basis" };
  }
  const registered = catalog.crates.get(policy.crate)!;
  let state: ObjectState = "accepted";
  if (piece.crate !== policy.crate) {
    state = "wrong_crate";
  } else if (piece.seal !== registered.seal) {
    state = "seal";
  } else if (Math.abs(piece.mass - policy.mass) > policy.tolerance) {
    state = "mass";
  } else if (piece.condition !== "clear") {
    state = "condition";
  } else if ((totals.get(piece.crate) ?? 0) > registered.capacity) {
    state = "capacity";
  }
  return { ...found, state };
}

function auditLoan(loan: Loan, books: Book[], catalog: Catalog, receipts: ReceiptIndex,
  advisories: AdvisoryIndex | undefined): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  if (books.length === 0) {
    return { ...base, state: "not_received" };
  }
  const [first, ...copies] = books.sort(stableSources);
  if (copies.some(copy => canonical([copy.received, copy.proof]) !== canonical([first.received, first.proof]))) {
    return { ...base, state: "duplicate_conflict" };
  }
  const origin = { received: first.received, proof: first.proof, source: first.span };
  if (first.received < loan.window.from || first.received >= loan.window.to) {
    return { ...base, ...origin, state: "late" };
  }
  const resolutions = advisories?.resolve(loan, catalog);
  const policies = new Map(loan.pieces.map(piece => [piece.object, piece]));
  const objects = [...new Set([...policies.keys(), ...(resolutions?.keys() ?? [])])].sort(order);
  const effective = new Map(objects.map(object => {
    const resolution = resolutions?.get(object);
    const policy = policies.get(object);
    let value: Effective;
    if (resolution?.kind === "exact") {
      value = { policy: resolution, crate: resolution.crate,
        agreement: { kind: "advisory", id: resolution.id, minute: resolution.minute } };
    } else if (resolution?.kind === "conflict") {
      value = { crate: policy?.crate ?? resolution.crate, disputed: resolution.ids };
    } else {
      value = { policy: policy!, crate: policy!.crate, agreement: { kind: "catalog" } };
    }
    return [object, value] as const;
  }));
  const index = new Map(first.pieces.map(piece => [piece.object, piece]));
  const expected = new Set(objects);
  const totals = new Map<string, number>();
  for (const piece of first.pieces) {
    totals.set(piece.crate, (totals.get(piece.crate) ?? 0) + piece.mass);
  }
  const items = objects.map(object =>
    checkObject(object, effective.get(object)!, index.get(object), catalog, totals));
  const crates = [...new Set(objects.map(object => effective.get(object)!.crate))].sort(order).map(crate => ({
    crate, total: totals.get(crate) ?? 0,
    inspection: receipts.check(loan.book, crate, catalog.crates.get(crate)!.seal, loan.receiver, first.proof, first.received),
  }));
  const unlisted = first.pieces.filter(piece => !expected.has(piece.object));
  const state = items.some(piece => piece.state !== "accepted") || unlisted.length ? "objects_held"
    : crates.some(crate => crate.inspection.state !== "confirmed") ? "receipts_held"
    : "ready";
  return { ...base, ...origin, state, items, crates, unlisted };
}

export function inspect(catalog: Catalog, books: readonly Book[], receipts: ReceiptIndex,
  cutoff: number, faults: IntakeFault[], advisories?: AdvisoryIndex) {
  const index = byBook(books, cutoff);
  const checked = [...catalog.loans.values()].sort((a, b) => order(a.book, b.book)).map(loan => {
    const key = loan.lender + "/" + loan.book;
    const matches = index.get(key) ?? [];
    index.delete(key);
    return auditLoan(loan, matches, catalog, receipts, advisories);
  });
  const other = [...index.values()].flat().sort(stableSources).map(book => ({
    book: book.book, lender: book.lender, proof: book.proof, span: book.span,
  }));
  return { checked, other, faults };
}
