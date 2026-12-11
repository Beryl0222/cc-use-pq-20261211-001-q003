import { fields, id, natural, positive, sha } from "../catalog/schema.js";
import { contents, type IntakeFault } from "./book.js";
import type { Span, WireItem } from "./frame.js";

const maxParts = 2048;
const maxSearch = 4096;

/**
 * A weighing statement arrives as separate numbered clauses and is closed by a
 * seal over the exact clause payload bytes.  Clauses may be interleaved with a
 * stray clause for another object; only a clause set that reproduces the seal
 * is used, so arrival order never decides which mass applies.
 */
export interface MassClause {
  type: "weigh";
  agreement: string;
  book: string;
  lender: string;
  revision: number;
  supersedes: number;
  part: number;
  parts: number;
  object: string;
  crate: string;
  mass: number;
  tolerance: number;
  received: number;
}

interface MassSeal {
  type: "weigh-seal";
  agreement: string;
  book: string;
  lender: string;
  revision: number;
  count: number;
  received: number;
  contents: string;
}

export interface FiledClause extends MassClause {
  span: Span;
  digest: string;
}

export type AgreementState = "complete" | "incomplete" | "unsealed" | "invalid" | "conflicted";

export interface MassAgreement {
  lender: string;
  book: string;
  agreement: string;
  revision: number;
  supersedes: number;
  state: AgreementState;
  reason?: string;
  parts: number;
  received?: number;
  seal?: string;
  sealSpan?: Span;
  /** Every visible clause for this agreement, in part order, including variants. */
  lines: FiledClause[];
  /** The single clause set proven by a seal, present only when complete. */
  chosen?: FiledClause[];
}

export function isMassPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const type = (payload as { type?: unknown }).type;
  return type === "weigh" || type === "weigh-seal";
}

function clause(payload: unknown): MassClause {
  const row = fields(payload, ["type", "agreement", "book", "lender", "revision", "supersedes",
    "part", "parts", "object", "crate", "mass", "tolerance", "received"], "weighing clause");
  const parts = positive(row.parts, "weighing part count", maxParts);
  const part = positive(row.part, "weighing ordinal", maxParts);
  if (part > parts) {
    throw new Error("weighing ordinal exceeds part count");
  }
  const mass = positive(row.mass, "weighed mass");
  return {
    type: "weigh", agreement: id(row.agreement, "agreement"), book: id(row.book, "book"),
    lender: id(row.lender, "lender"), revision: positive(row.revision, "weighing revision"),
    supersedes: natural(row.supersedes, "superseded revision"),
    part, parts, object: id(row.object, "object"), crate: id(row.crate, "crate"), mass,
    tolerance: natural(row.tolerance, "weighing tolerance", mass),
    received: natural(row.received, "weighing minute"),
  };
}

function seal(payload: unknown): MassSeal {
  const row = fields(payload, ["type", "agreement", "book", "lender", "revision",
    "count", "received", "contents"], "weighing seal");
  return {
    type: "weigh-seal", agreement: id(row.agreement, "agreement"), book: id(row.book, "book"),
    lender: id(row.lender, "lender"), revision: positive(row.revision, "weighing revision"),
    count: positive(row.count, "seal count", maxParts), received: natural(row.received, "weighing minute"),
    contents: sha(row.contents, "agreement digest"),
  };
}

interface Sealed {
  record: MassSeal;
  span: Span;
  digest: string;
}

interface LineGroup {
  lender: string;
  book: string;
  agreement: string;
  revision: number;
  supersedes: number;
  parts: number;
  partsAgree: boolean;
  clauses: FiledClause[];
  seals: Sealed[];
  start: number;
  end: number;
  source: string;
}

function groupKey(lender: string, book: string, agreement: string, revision: number) {
  return [lender, book, agreement, revision].join("/");
}

export class WeighIntake {
  private readonly groups = new Map<string, LineGroup>();
  readonly faults: IntakeFault[] = [];

  receive(item: WireItem) {
    if (item.kind === "fault") {
      this.faults.push({ span: item.span, reason: "wire:" + item.reason });
      return;
    }
    // Route by the record's own type.  A clause and a seal carry different
    // fields, so trying one shape and then the other would misreport a
    // malformed record under the wrong vocabulary.
    const type = (item.payload as { type?: unknown } | null)?.type;
    let record: MassClause | MassSeal;
    try {
      if (type === "weigh") {
        record = clause(item.payload);
      } else if (type === "weigh-seal") {
        record = seal(item.payload);
      } else {
        throw new Error("unknown weighing record");
      }
    } catch (error) {
      this.faults.push({ span: item.span, reason: error instanceof Error ? error.message : "invalid weighing record" });
      return;
    }
    const key = groupKey(record.lender, record.book, record.agreement, record.revision);
    const group = this.groups.get(key) ?? {
      lender: record.lender, book: record.book, agreement: record.agreement, revision: record.revision,
      supersedes: 0, parts: 0, partsAgree: true, clauses: [], seals: [],
      start: item.span.start, end: item.span.end, source: item.span.source,
    };
    group.start = Math.min(group.start, item.span.start);
    group.end = Math.max(group.end, item.span.end);
    if (record.type === "weigh") {
      if (group.parts === 0) {
        group.parts = record.parts;
      } else if (group.parts !== record.parts) {
        group.partsAgree = false;
      }
      group.supersedes = Math.max(group.supersedes, record.supersedes);
      group.clauses.push({ ...record, span: item.span, digest: item.digest });
    } else {
      group.seals.push({ record, span: item.span, digest: item.digest });
    }
    this.groups.set(key, group);
  }

  /**
   * Resolve the statements visible before `cutoff`.  A clause or seal that
   * arrives at or after the cutoff is invisible to this conclusion, so a later
   * statement can never rewrite an earlier one.
   */
  resolve(cutoff = Number.MAX_SAFE_INTEGER): MassAgreement[] {
    const result: MassAgreement[] = [];
    for (const group of this.groups.values()) {
      const clauses = group.clauses.filter(item => item.received <= cutoff)
        .sort((a, b) => a.part - b.part || a.span.start - b.span.start || (a.digest < b.digest ? -1 : 1));
      const seals = group.seals.filter(item => item.record.received <= cutoff)
        .sort((a, b) => a.record.received - b.record.received || a.span.start - b.span.start);
      if (clauses.length === 0 && seals.length === 0) {
        continue;
      }
      result.push(resolve(group, clauses, seals));
    }
    return result.sort((a, b) => order(a.lender, b.lender) || order(a.book, b.book) ||
      order(a.agreement, b.agreement) || a.revision - b.revision);
  }

  get agreements(): MassAgreement[] {
    return this.resolve();
  }
}

function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueByDigest(items: readonly FiledClause[]) {
  const seen = new Set<string>();
  const result: FiledClause[] = [];
  for (const item of items) {
    if (!seen.has(item.digest)) {
      seen.add(item.digest);
      result.push(item);
    }
  }
  return result;
}

function resolve(group: LineGroup, clauses: FiledClause[], seals: Sealed[]): MassAgreement {
  const base = {
    lender: group.lender, book: group.book, agreement: group.agreement,
    revision: group.revision, supersedes: group.supersedes, parts: group.parts,
    lines: uniqueByDigest(clauses),
  };
  if (!group.partsAgree || group.parts === 0) {
    return { ...base, state: "invalid", reason: "inconsistent_part_count" };
  }
  if (clauses.length === 0) {
    return { ...base, state: "incomplete", reason: "missing_clauses" };
  }
  if (seals.length === 0) {
    return { ...base, state: "unsealed", reason: "unsealed" };
  }
  const ordered = uniqueByDigest(clauses);
  const perPart = [] as FiledClause[][];
  let missing = false;
  for (let part = 1; part <= group.parts; part++) {
    const entries = ordered.filter(item => item.part === part);
    if (entries.length === 0) {
      missing = true;
    }
    perPart.push(entries);
  }
  if (missing) {
    return { ...base, state: "incomplete", reason: "missing_part" };
  }
  const candidates = seals.filter(item => item.record.count === group.parts);
  if (candidates.length === 0) {
    return { ...base, state: "incomplete", reason: "missing_seal" };
  }
  let product = 1;
  for (const entries of perPart) {
    product *= entries.length;
    if (product > maxSearch) {
      return { ...base, state: "conflicted", reason: "ambiguous_clauses" };
    }
  }
  const found = new Map<string, { chosen: FiledClause[]; seal: Sealed }>();
  const visit = (part: number, chosen: FiledClause[]) => {
    if (part === perPart.length) {
      const digest = contents(chosen.map(item => item.digest));
      const matching = candidates.filter(item => item.record.contents === digest);
      if (matching.length > 0) {
        const seal = matching[matching.length - 1];
        const key = chosen.map(item => item.digest).join("\n");
        if (!found.has(key)) {
          found.set(key, { chosen: [...chosen], seal });
        }
      }
      return;
    }
    for (const entry of perPart[part]) {
      visit(part + 1, [...chosen, entry]);
    }
  };
  visit(0, []);
  if (found.size === 0) {
    return { ...base, state: "invalid", reason: "seal_mismatch" };
  }
  if (found.size > 1) {
    return { ...base, state: "conflicted", reason: "multiple_agreements" };
  }
  const [{ chosen, seal }] = [...found.values()];
  const objects = new Set<string>();
  for (const item of chosen) {
    if (objects.has(item.object)) {
      return { ...base, state: "invalid", reason: "repeated_object", chosen };
    }
    objects.add(item.object);
  }
  return { ...base, state: "complete", received: Math.max(...chosen.map(item => item.received)),
    seal: seal.record.contents, sealSpan: seal.span, chosen };
}
