import { canonical, fields, id, list, natural, order, positive } from "../catalog/schema.js";
import type { Catalog, Loan } from "../catalog/loans.js";

/**
 * In-transit weighing instructions from a lending museum. Each entry is one
 * complete mass agreement for a single object of one book. Entries arrive
 * piecemeal: the latest entry at or before the cutoff supersedes earlier
 * ones for the same object, while diverging entries at the same minute or a
 * retransmitted id with altered content leave the basis of that object
 * unclear. Entries from another museum, naming another book's object or a
 * crate the agreement cannot mean, never apply.
 */
export interface Advisory {
  id: string;
  lender: string;
  book: string;
  object: string;
  crate: string;
  mass: number;
  tolerance: number;
  minute: number;
}

export type Agreement = { kind: "catalog" } | { kind: "advisory"; id: string; minute: number };

export type Resolution =
  | { kind: "exact"; crate: string; mass: number; tolerance: number; id: string; minute: number }
  | { kind: "conflict"; crate: string; ids: string[] };

function advisory(raw: unknown): Advisory {
  const row = fields(raw, ["id", "lender", "book", "object", "crate", "mass", "tolerance", "minute"], "mass advisory");
  const mass = positive(row.mass, "advisory mass");
  return { id: id(row.id, "advisory id"), lender: id(row.lender, "lender"), book: id(row.book, "book"),
    object: id(row.object, "object"), crate: id(row.crate, "crate"), mass,
    tolerance: natural(row.tolerance, "tolerance", mass), minute: natural(row.minute, "advisory minute") };
}

export function advisories(raw: unknown): Advisory[] {
  const input = fields(raw, ["format", "advisories"], "mass advisory list");
  if (input.format !== "loan-mass-advisories/1") {
    throw new Error("unknown mass advisory format");
  }
  return list(input.advisories, 10_000, advisory);
}

export class AdvisoryIndex {
  private readonly visible: Advisory[];
  private readonly altered: Set<string>;
  private readonly objectBook: Map<string, string>;

  constructor(rows: readonly Advisory[], cutoff: number, catalog: Catalog) {
    this.visible = rows.filter(row => row.minute <= cutoff);
    const byId = new Map<string, Advisory[]>();
    for (const row of this.visible) {
      const token = row.lender + "/" + row.id;
      const copies = byId.get(token) ?? [];
      copies.push(row);
      byId.set(token, copies);
    }
    this.altered = new Set();
    for (const [token, copies] of byId) {
      if (copies.slice(1).some(copy => canonical(copy) !== canonical(copies[0]))) {
        this.altered.add(token);
      }
    }
    this.objectBook = new Map();
    for (const loan of catalog.loans.values()) {
      for (const piece of loan.pieces) {
        this.objectBook.set(piece.object, loan.book);
      }
    }
  }

  /** Latest complete, exact instruction per object of the loan, where one applies. */
  resolve(loan: Loan, catalog: Catalog): Map<string, Resolution> {
    const policies = new Map(loan.pieces.map(piece => [piece.object, piece]));
    const candidates = new Map<string, Advisory[]>();
    for (const row of this.visible) {
      if (row.book !== loan.book || row.lender !== loan.lender) {
        continue;
      }
      const policy = policies.get(row.object);
      if (policy ? row.crate !== policy.crate
        : this.objectBook.has(row.object) || catalog.crates.get(row.crate)?.owner !== loan.lender) {
        continue;
      }
      const entries = candidates.get(row.object) ?? [];
      entries.push(row);
      candidates.set(row.object, entries);
    }
    const result = new Map<string, Resolution>();
    for (const [object, entries] of candidates) {
      const latest = Math.max(...entries.map(entry => entry.minute));
      const selected = entries.filter(entry => entry.minute === latest);
      const ids = [...new Set(selected.map(entry => entry.id))].sort(order);
      const first = selected[0];
      const disputed = selected.some(entry => this.altered.has(entry.lender + "/" + entry.id)) ||
        selected.slice(1).some(entry => canonical(entry) !== canonical(first));
      if (disputed) {
        result.set(object, { kind: "conflict", crate: first.crate, ids });
      } else {
        result.set(object, { kind: "exact", crate: first.crate, mass: first.mass,
          tolerance: first.tolerance, id: ids[0], minute: latest });
      }
    }
    return result;
  }
}
