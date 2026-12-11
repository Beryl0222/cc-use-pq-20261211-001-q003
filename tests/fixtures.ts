import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Inputs } from "../src/dispatch/archive.js";
import { contents } from "../src/wire/book.js";
import { encodeFrame, hash } from "../src/wire/frame.js";

export function piece(object: string, crate: string, seal: string, number = 1) {
  return { type: "piece", number, object, crate, seal, mass: 500, condition: "clear",
    note: '瓷盘与𠀀字 "蓝册"\n已登记' };
}

export function source(book: string, lender: string, earliest: number, entries: unknown[]) {
  const proof = contents(entries.map(entry => hash(JSON.stringify(entry))));
  return {
    proof,
    file: Buffer.concat([
      encodeFrame({ type: "open", book, lender, received: earliest }),
      ...entries.map(encodeFrame),
      encodeFrame({ type: "close", count: entries.length, contents: proof }),
    ]),
  };
}

export function catalog() {
  return {
    version: 1,
    edition: "Winter",
    loans: [
      {
        book: "Slate", lender: "North", receiver: "Atrium", from: 5, to: 34, deposit: 8,
        pieces: [
          { object: "Dish", crate: "BoxN", mass: 500, tolerance: 15, display: "Daily" },
          { object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, display: "Brickwork" },
        ],
      },
      {
        book: "Stamp", lender: "East", receiver: "Atrium", from: 6, to: 54, deposit: 12,
        pieces: [{ object: "StampA", crate: "BoxE", mass: 500, tolerance: 4, display: "Letters" }],
      },
    ],
    crates: [
      { crate: "BoxN", seal: "TieN", owner: "North", capacity: 1100 },
      { crate: "BoxE", seal: "TieE", owner: "East", capacity: 700 },
    ],
    facilities: [
      { owner: "Atrium", bay: "Main", maximumMass: 2000, windows: [{ from: 45, to: 110 }] },
      { owner: "Atrium", bay: "Small", maximumMass: 700, windows: [{ from: 45, to: 110 }] },
      { owner: "Another", bay: "Outside", maximumMass: 4000, windows: [{ from: 10, to: 100 }] },
    ],
  };
}

export function plan() {
  return {
    requests: [
      { id: "SlateDelivery", book: "Slate", handling: "reserved", options: [
        { bay: "Outside", from: 42, to: 55 },
        { bay: "Small", from: 47, to: 60 },
        { bay: "Main", from: 51, to: 63 },
      ] },
      { id: "StampDelivery", book: "Stamp", handling: "ordinary", options: [
        { bay: "Main", from: 59, to: 71 },
        { bay: "Main", from: 63, to: 75 },
      ] },
    ],
    unavailable: [],
  };
}

export function receipt(receipt: string, book: string, crate: string, seal: string, proof: string) {
  return { receipt, book, crate, museum: "Atrium", seal, proof, minute: 29, state: "confirmed" };
}

export interface ClauseSpec {
  agreement?: string;
  book: string;
  lender: string;
  revision?: number;
  supersedes?: number;
  object: string;
  crate: string;
  mass: number;
  tolerance?: number;
  received?: number;
}

/** A complete statement as exact payload frames; the seal covers these bytes. */
export function weighing(parts: ClauseSpec[], closeMinute?: number) {
  const agreement = parts[0].agreement ?? "Weigh1";
  const revision = parts[0].revision ?? 1;
  const payloads = parts.map((part, index) => ({
    type: "weigh", agreement, book: part.book, lender: part.lender, revision,
    supersedes: part.supersedes ?? 0, part: index + 1, parts: parts.length,
    object: part.object, crate: part.crate, mass: part.mass, tolerance: part.tolerance ?? 0,
    received: part.received ?? 20,
  }));
  const proof = contents(payloads.map(payload => hash(JSON.stringify(payload))));
  const seal = {
    type: "weigh-seal", agreement, book: parts[0].book, lender: parts[0].lender, revision,
    count: parts.length, received: closeMinute ?? 21, contents: proof,
  };
  return { proof, payloads, seal, file: Buffer.concat([...payloads, seal].map(encodeFrame)) };
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "loan-fixture-"));
  const path = (name: string) => join(root, name);
  const json = async (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));
  const slate = source("Slate", "North", 16, [piece("Dish", "BoxN", "TieN"), piece("Brick", "BoxN", "TieN", 2)]);
  const stamp = source("Stamp", "East", 23, [piece("StampA", "BoxE", "TieE")]);
  const checks = [receipt("NorthAccepted", "Slate", "BoxN", "TieN", slate.proof),
    receipt("EastAccepted", "Stamp", "BoxE", "TieE", stamp.proof)];
  await writeFile(path("north.book"), slate.file);
  await writeFile(path("east.book"), stamp.file);
  await json("inventory.json", { streams: [{ source: "NorthShelf", file: "north.book" },
    { source: "EastShelf", file: "east.book" }] });
  await json("catalog.json", catalog());
  await json("receipts.json", { receipts: checks });
  await json("plan.json", plan());
  const inputs: Inputs = { catalog: path("catalog.json"), receipts: path("receipts.json"),
    inventory: path("inventory.json"), plan: path("plan.json"), width: 128 };
  return { path, inputs, json, slate, stamp, checks,
    close: () => rm(root, { recursive: true, force: true }) };
}

/** Overwrite a stream file and list it as an additional weighing source. */
export async function weighingSource(
  data: Awaited<ReturnType<typeof fixture>>, name: string, file: Buffer, source = "NorthScale",
) {
  await writeFile(data.path(name), file);
  const inventory = JSON.parse(await readFile(data.inputs.inventory, "utf8"));
  inventory.streams = inventory.streams.filter((row: { source: string }) => row.source !== source);
  inventory.streams.push({ source, file: name });
  await data.json("inventory.json", inventory);
}
