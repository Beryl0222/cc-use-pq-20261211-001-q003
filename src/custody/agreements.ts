import type { Loan, ObjectPolicy } from "../catalog/loans.js";
import { canonical } from "../catalog/schema.js";
import type { Span } from "../wire/frame.js";
import type { MassAgreement } from "../wire/weighing.js";

/**
 * The mass a piece is checked against, and where that mass comes from.
 * `revision` 0 is the signed catalog agreement; a weighing statement carries
 * its own revision and supersedes the revision before it.
 */
export interface MassBasis {
  source: "catalog" | "weighing";
  revision: number;
  mass: number;
  tolerance: number;
  agreement?: string;
  seal?: string;
  span?: Span;
  sealSpan?: Span;
}

export type AgreementState = "signed" | "weighed" | "unweighed" | "unclear" | "conflicted";

export interface AgreementDecision {
  object: string;
  state: AgreementState;
  reason?: string;
  basis?: MassBasis;
  revision?: number;
  agreement?: string;
  seal?: string;
  span?: Span;
  sealSpan?: Span;
}

interface Chain {
  complete: Map<number, MassAgreement>;
  conflicted: Set<number>;
  highest: number;
  /** Highest revision whose whole supersedes chain back to the catalog is intact. */
  reachable: number;
}

function chain(statements: readonly MassAgreement[]): Chain {
  const complete = new Map<number, MassAgreement>();
  const conflicted = new Set<number>();
  let highest = 0;
  for (const item of statements) {
    if (item.state !== "complete" || !item.seal || !item.chosen) {
      continue;
    }
    highest = Math.max(highest, item.revision);
    const prior = complete.get(item.revision);
    if (prior && canonical((prior.chosen ?? []).map(entry => entry.digest)) !==
        canonical((item.chosen ?? []).map(entry => entry.digest))) {
      // Two differently sealed statements claim the same revision; neither can
      // silently win, even if one happens to carry the object in question.
      conflicted.add(item.revision);
      continue;
    }
    if (!prior) {
      complete.set(item.revision, item);
    }
  }
  let reachable = 0;
  while (complete.has(reachable + 1) && !conflicted.has(reachable + 1) &&
         complete.get(reachable + 1)!.supersedes === reachable) {
    reachable += 1;
  }
  return { complete, conflicted, highest, reachable };
}

function clause(statement: MassAgreement, object: string) {
  return statement.chosen!.find(item => item.object === object);
}

function decide(loan: Loan, policy: ObjectPolicy, statements: readonly MassAgreement[]): AgreementDecision {
  const relevant = statements.filter(item => item.book === loan.book && item.lender === loan.lender);
  const links = chain(relevant);
  const covered = (revision: number) => {
    const statement = links.complete.get(revision);
    return statement ? clause(statement, policy.object) : undefined;
  };
  const coveredAnywhere = (revision: number) => relevant.some(item =>
    item.state === "complete" && item.revision === revision && clause(item, policy.object) !== undefined);
  // Two sealed statements of one revision are an ambiguity about the base
  // document itself, so the object waits for review instead of picking a side.
  const ambiguous = relevant.filter(item => item.state === "conflicted" &&
      item.reason === "multiple_agreements" && item.lines.some(line => line.object === policy.object))
    .map(item => item.revision);
  const conflict = [...new Set([...links.conflicted].filter(coveredAnywhere).concat(ambiguous))]
    .sort((a, b) => b - a)[0];
  const unreachable = [...links.complete.keys()]
    .filter(revision => revision > links.reachable && covered(revision) !== undefined)
    .sort((a, b) => b - a)[0];
  const usable = [...links.complete.keys()]
    .filter(revision => revision <= links.reachable && covered(revision) !== undefined)
    .sort((a, b) => b - a)[0];
  const base = { object: policy.object };
  if (conflict !== undefined) {
    return { ...base, state: "conflicted", reason: "multiple_sealed_versions", revision: conflict };
  }
  // A later statement that omits this object leaves the earlier agreed mass in
  // force; only an intact, seal-proven statement that does name it supersedes.
  if (unreachable !== undefined) {
    const statement = links.complete.get(unreachable)!;
    const line = clause(statement, policy.object)!;
    const prior = usable !== undefined ? links.complete.get(usable)! : undefined;
    const priorLine = prior ? clause(prior, policy.object) : undefined;
    if (priorLine) {
      return { ...base, state: "weighed", revision: prior!.revision, agreement: prior!.agreement,
        seal: prior!.seal, span: priorLine.span, sealSpan: prior!.sealSpan,
        basis: { source: "weighing", revision: prior!.revision, mass: priorLine.mass,
          tolerance: priorLine.tolerance, agreement: prior!.agreement, seal: prior!.seal,
          span: priorLine.span, sealSpan: prior!.sealSpan } };
    }
    return { ...base, state: "unclear", reason: "unverified_base_revision", revision: unreachable,
      agreement: statement.agreement, span: line.span, sealSpan: statement.sealSpan };
  }
  if (usable !== undefined) {
    const statement = links.complete.get(usable)!;
    const line = clause(statement, policy.object)!;
    return { ...base, state: "weighed", revision: usable, agreement: statement.agreement,
      seal: statement.seal, span: line.span, sealSpan: statement.sealSpan,
      basis: { source: "weighing", revision: usable, mass: line.mass, tolerance: line.tolerance,
        agreement: statement.agreement, seal: statement.seal, span: line.span, sealSpan: statement.sealSpan } };
  }
  // A complete statement that simply does not mention this object does not
  // replace the originally signed catalog mass.
  if (policy.mass !== undefined && policy.tolerance !== undefined) {
    return { ...base, state: "signed", revision: 0,
      basis: { source: "catalog", revision: 0, mass: policy.mass, tolerance: policy.tolerance } };
  }
  return { ...base, state: "unweighed", reason: "no_complete_mass_statement" };
}

export function agreedMasses(loan: Loan, statements: readonly MassAgreement[]): Map<string, AgreementDecision> {
  const result = new Map<string, AgreementDecision>();
  for (const policy of loan.pieces) {
    result.set(policy.object, decide(loan, policy, statements));
  }
  return result;
}
