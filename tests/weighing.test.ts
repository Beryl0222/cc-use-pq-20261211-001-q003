import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, preview, trace, verify } from "../src/dispatch/archive.js";
import { encodeFrame } from "../src/wire/frame.js";
import { catalog, fixture, piece, source, weighing, weighingSource } from "./fixtures.js";

function slateOf(result: Awaited<ReturnType<typeof preview>>) {
  return result.checked.find(row => row.book === "Slate")!;
}
function dish(result: Awaited<ReturnType<typeof preview>>) {
  return slateOf(result).items.find(row => row.object === "Dish")!;
}

/** Catalog where Dish has no agreed mass and must wait for a weighing statement. */
function unagreed() {
  const scope = catalog();
  const dish = scope.loans[0].pieces[0];
  delete (dish as { mass?: number }).mass;
  delete (dish as { tolerance?: number }).tolerance;
  return scope;
}

test("an object without a signed mass and without a statement stays clearly unweighed", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const result = await preview(data.inputs, 35);
  assert.deepEqual(
    [dish(result).object, dish(result).state, dish(result).reason, dish(result).agreedMass],
    ["Dish", "unweighed", "no_complete_mass_statement", undefined]);
  assert.equal(slateOf(result).state, "objects_held");
  assert.equal(result.schedule[0].state, "not_ready");
  // The independently agreed sibling still proceeds.
  const stamp = result.checked.find(row => row.book === "Stamp")!;
  assert.equal(stamp.state, "ready");
  assert.equal(result.schedule[1].state, "scheduled");
});

test("a sealed statement fixes the mass and the object can be scheduled again", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  await weighingSource(data, "north.weigh", statement.file);
  const result = await preview(data.inputs, 35);
  assert.deepEqual(
    [dish(result).state, dish(result).basis, dish(result).agreedMass, dish(result).revision],
    ["accepted", "weighing", 500, 1]);
  assert.equal(slateOf(result).state, "ready");
  assert.equal(result.schedule[0].state, "scheduled");
  const listed = result.agreements.find(row => row.book === "Slate")!;
  assert.equal(listed.state, "complete");
  assert.equal(listed.seal, statement.proof);
  assert.equal(listed.clauses.length, 2);
});

test("clauses arriving out of order and a misfiled clause for another object still seal correctly", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  const stray = encodeFrame({ type: "weigh", agreement: "Weigh1", book: "Slate", lender: "North",
    revision: 1, supersedes: 0, part: 1, parts: 2, object: "StampA", crate: "BoxE",
    mass: 999, tolerance: 999, received: 20 });
  const order = [statement.payloads[1], JSON.parse(stray.subarray(stray.indexOf(58) + 1, stray.length - 1).toString()),
    statement.payloads[0], statement.seal].map(encodeFrame);
  // Only the two clauses the seal covers are usable; the stray clause is ignored.
  await weighingSource(data, "north.weigh", Buffer.concat(order));
  const result = await preview(data.inputs, 35);
  assert.equal(dish(result).state, "accepted");
  assert.equal(dish(result).agreedMass, 500);
  const stamp = result.checked.find(row => row.book === "Stamp")!;
  assert.equal(stamp.items[0].state, "accepted");
  assert.equal(stamp.items[0].basis, "catalog");
});

test("an incomplete statement leaves the object unweighed until its seal arrives", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  const partial = Buffer.concat([statement.payloads[0], statement.payloads[1]].map(encodeFrame));
  await weighingSource(data, "north.weigh", partial);
  const early = await preview(data.inputs, 35);
  assert.equal(dish(early).state, "unweighed");
  assert.equal(early.agreements[0].state, "unsealed");
  await weighingSource(data, "north.weigh", statement.file);
  const later = await preview(data.inputs, 35);
  assert.equal(dish(later).state, "accepted");
  assert.equal(later.agreements[0].state, "complete");
});

test("a later complete statement that omits an object leaves its earlier mass in force", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const first = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ], 21);
  const second = weighing([
    { agreement: "Weigh1", book: "Slate", lender: "North", revision: 2, supersedes: 1,
      object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, received: 40 },
  ], 41);
  await weighingSource(data, "north.weigh", Buffer.concat([first.file, second.file]));
  const result = await preview(data.inputs, 45);
  assert.deepEqual([dish(result).state, dish(result).revision, dish(result).agreedMass],
    ["accepted", 1, 500]);
});

test("a later complete statement that omits an object keeps the signed catalog mass", async t => {
  const data = await fixture();
  t.after(data.close);
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  await weighingSource(data, "north.weigh", statement.file);
  const result = await preview(data.inputs, 35);
  assert.deepEqual([dish(result).state, dish(result).basis, dish(result).agreedMass],
    ["accepted", "catalog", 500]);
  const brick = slateOf(result).items.find(row => row.object === "Brick")!;
  assert.deepEqual([brick.basis, brick.revision], ["weighing", 1]);
});

test("a genuine overweight result holds the object and blocks its bay on mass", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15, received: 30 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, received: 30 },
  ], 31);
  await weighingSource(data, "north.weigh", statement.file);
  const update = source("Slate", "North", 16, [
    { ...piece("Dish", "BoxN", "TieN"), mass: 560 }, piece("Brick", "BoxN", "TieN", 2),
  ]);
  await writeFile(data.path("north.book"), update.file);
  await data.json("receipts.json", { receipts: [...data.checks,
    { receipt: "NewNorth", book: "Slate", crate: "BoxN", museum: "Atrium", seal: "TieN",
      proof: update.proof, minute: 29, state: "confirmed" }] });
  const scope = catalog();
  scope.facilities[1].maximumMass = 700;
  await data.json("catalog.json", { ...unagreed(), facilities: scope.facilities });
  const result = await preview(data.inputs, 35);
  assert.deepEqual([dish(result).state, dish(result).reason], ["mass", "outside_agreed_tolerance"]);
  assert.equal(slateOf(result).state, "objects_held");
  assert.equal(result.schedule[0].state, "not_ready");
  assert.equal(result.schedule[1].state, "scheduled");
});

test("a new revision only applies when its stamp has arrived; the old signed answer and bytes survive", async t => {
  const data = await fixture();
  t.after(data.close);
  const first = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15, received: 20 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, received: 20 },
  ], 21);
  await weighingSource(data, "north.weigh", first.file);
  const old = data.path("old.json");
  const issued = await issue(data.inputs, 25, old);
  assert.equal(dish(issued.report as never).revision, 1);

  const second = weighing([
    { agreement: "Weigh1", book: "Slate", lender: "North", revision: 2, supersedes: 1,
      object: "Dish", crate: "BoxN", mass: 505, tolerance: 15, received: 40 },
    { agreement: "Weigh1", book: "Slate", lender: "North", revision: 2, supersedes: 1,
      object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, received: 40 },
  ], 41);
  const original = await readFile(data.path("north.weigh"));
  await writeFile(data.path("north.weigh"), Buffer.concat([first.file, second.file]));
  // Before the new stamp arrives, the old conclusion is unchanged.
  const before = await preview(data.inputs, 25);
  assert.equal(dish(before).revision, 1);
  assert.equal(dish(before).agreedMass, 500);
  const after = await preview(data.inputs, 45);
  assert.equal(dish(after).revision, 2);
  assert.equal(dish(after).agreedMass, 505);

  // Replaying against the previously issued weighing materials returns the
  // original conclusion and originals; the new statement cannot rewrite it.
  await writeFile(data.path("north.weigh"), original);
  assert.deepEqual(await verify(data.inputs, old), { verified: true, checksum: issued.checksum });
  const evidence = await trace(old, data.inputs.inventory, "Slate", "Dish");
  assert.equal(evidence.revision, 1);
  assert.equal(evidence.agreedMass, 500);
  const clause = JSON.parse(Buffer.from(evidence.agreement!.originalBase64, "base64")
    .subarray(Buffer.from(evidence.agreement!.originalBase64, "base64").indexOf(58) + 1)
    .toString().trim());
  assert.equal(clause.object, "Dish");
  assert.equal(clause.mass, 500);
  assert.match(Buffer.from(evidence.seal!.originalBase64, "base64").toString(), /weigh-seal/);
  // The item bytes and the clause bytes both come from the original source.
  assert.equal(JSON.parse(Buffer.from(evidence.originalBase64, "base64")
    .subarray(Buffer.from(evidence.originalBase64, "base64").indexOf(58) + 1).toString().trim()).object, "Dish");
  assert.equal(evidence.agreement!.span.source, "NorthScale");
  assert.equal(evidence.seal!.span.source, "NorthScale");
  assert.ok(evidence.span.start >= 0 && evidence.span.end > evidence.span.start);
});

test("a revision whose base statement is missing is clearly unclear, not silently applied", async t => {
  const data = await fixture();
  t.after(data.close);
  const second = weighing([
    { agreement: "Weigh1", book: "Slate", lender: "North", revision: 2, supersedes: 1,
      object: "Dish", crate: "BoxN", mass: 505, tolerance: 15, received: 40 },
    { agreement: "Weigh1", book: "Slate", lender: "North", revision: 2, supersedes: 1,
      object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, received: 40 },
  ], 41);
  await weighingSource(data, "north.weigh", second.file);
  const result = await preview(data.inputs, 45);
  assert.deepEqual([dish(result).state, dish(result).reason, dish(result).revision],
    ["unclear", "unverified_base_revision", 2]);
  assert.equal(slateOf(result).state, "objects_held");
  // The independent book keeps its catalog answer.
  const stamp = result.checked.find(row => row.book === "Stamp")!;
  assert.deepEqual([stamp.state, stamp.items[0].basis, stamp.items[0].revision], ["ready", "catalog", 0]);
});

test("two sealed statements of the same revision conflict rather than choosing one", async t => {
  const data = await fixture();
  t.after(data.close);
  const first = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  const conflicting = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 505, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  await weighingSource(data, "north.weigh", Buffer.concat([first.file, conflicting.file]));
  const result = await preview(data.inputs, 35);
  assert.deepEqual([dish(result).state, dish(result).reason], ["conflicted", "multiple_sealed_versions"]);
  assert.equal(slateOf(result).state, "objects_held");
});

test("a statement from another lender cannot supply an unagreed mass", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const foreign = weighing([
    { book: "Slate", lender: "Another", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "Another", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  await weighingSource(data, "north.weigh", foreign.file);
  const result = await preview(data.inputs, 35);
  assert.equal(dish(result).state, "unweighed");
  assert.equal(dish(result).basis, undefined);
  assert.equal(slateOf(result).state, "objects_held");
});

test("one-byte reads and statements split across sources agree with a wide read", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", unagreed());
  const statement = weighing([
    { book: "Slate", lender: "North", object: "Dish", crate: "BoxN", mass: 500, tolerance: 15 },
    { book: "Slate", lender: "North", object: "Brick", crate: "BoxN", mass: 500, tolerance: 15 },
  ]);
  await weighingSource(data, "north.weigh", statement.file);
  const wide = await preview({ ...data.inputs, width: 65_536 }, 35);
  const narrow = await preview({ ...data.inputs, width: 1 }, 35);
  assert.deepEqual(narrow, wide);
  assert.equal(dish(wide).state, "accepted");
  // The same clauses split across two listed sources still close as one seal.
  await writeFile(data.path("north.weigh"), statement.payloads[0] && encodeFrame(statement.payloads[0]));
  await writeFile(data.path("north.weigh2"), Buffer.concat([
    encodeFrame(statement.payloads[1]), encodeFrame(statement.seal)]));
  await data.json("inventory.json", { streams: [
    { source: "NorthShelf", file: "north.book" }, { source: "EastShelf", file: "east.book" },
    { source: "ScaleA", file: "north.weigh" }, { source: "ScaleB", file: "north.weigh2" },
  ] });
  const across = await preview(data.inputs, 35);
  assert.equal(across.agreements.length, 1);
  assert.equal(across.agreements[0].state, "complete");
  assert.equal(across.agreements[0].seal, statement.proof);
  assert.equal(dish(across).state, "accepted");
});
