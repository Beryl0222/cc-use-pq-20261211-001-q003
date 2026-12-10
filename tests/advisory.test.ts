import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, preview, trace, verify, type Inputs } from "../src/dispatch/archive.js";
import { catalog, fixture, piece, receipt, source } from "./fixtures.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function weighing(id: string, object: string, crate: string, mass: number, minute: number, extra: object = {}) {
  return { id, lender: "North", book: "Slate", object, crate, mass, tolerance: 15, minute, ...extra };
}

async function withAdvisories(f: Fixture, entries: unknown[]): Promise<Inputs> {
  await f.json("advisories.json", { format: "loan-mass-advisories/1", advisories: entries });
  return { ...f.inputs, advisories: f.path("advisories.json") };
}

test("instructions agreed in transit cover an unlisted crate and name each item's basis", async t => {
  const f = await fixture();
  t.after(f.close);
  const scope = catalog();
  scope.crates.push({ crate: "BoxN2", seal: "TieN2", owner: "North", capacity: 800 });
  await f.json("catalog.json", scope);
  const update = source("Slate", "North", 16, [
    piece("Dish", "BoxN", "TieN"), piece("Brick", "BoxN", "TieN", 2), piece("Vase", "BoxN2", "TieN2", 3),
  ]);
  await writeFile(f.path("north.book"), update.file);
  await f.json("receipts.json", { receipts: [
    receipt("NorthAccepted", "Slate", "BoxN", "TieN", update.proof),
    receipt("NorthVase", "Slate", "BoxN2", "TieN2", update.proof),
    f.checks[1],
  ] });
  const held = await preview(f.inputs, 35);
  assert.equal(held.checked[0].state, "objects_held");
  assert.deepEqual(held.checked[0].unlisted.map(row => row.object), ["Vase"]);
  assert.equal(held.inputs.advisories, undefined);
  const inputs = await withAdvisories(f, [weighing("WeighVase", "Vase", "BoxN2", 500, 20)]);
  const report = await preview(inputs, 35);
  assert.equal(typeof report.inputs.advisories, "string");
  const slate = report.checked[0];
  assert.equal(slate.state, "ready");
  const items = new Map(slate.items.map(row => [row.object, row]));
  assert.deepEqual(items.get("Dish")!.agreement, { kind: "catalog" });
  assert.deepEqual(items.get("Brick")!.agreement, { kind: "catalog" });
  assert.deepEqual(items.get("Vase")!.agreement, { kind: "advisory", id: "WeighVase", minute: 20 });
  assert.deepEqual(slate.crates.map(row => [row.crate, row.total, row.inspection.state]), [
    ["BoxN", 1000, "confirmed"], ["BoxN2", 500, "confirmed"],
  ]);
  assert.deepEqual(report.schedule[0].attempts.map(row => row.status), ["wrong_destination", "mass", "scheduled"]);
  assert.equal(report.schedule[0].chosen!.bay, "Main");
  assert.equal(report.schedule[1].chosen!.from, 63);
});

test("a misdirected entry holds its object until a later exact instruction corrects it", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [
    weighing("WrongDish", "Dish", "BoxN", 900, 20),
    weighing("FixedDish", "Dish", "BoxN", 500, 30),
  ]);
  const middle = await preview(inputs, 29);
  assert.equal(middle.checked[0].state, "objects_held");
  const dish = middle.checked[0].items.find(row => row.object === "Dish")!;
  assert.equal(dish.state, "mass");
  assert.deepEqual(dish.agreement, { kind: "advisory", id: "WrongDish", minute: 20 });
  assert.equal(middle.checked[1].state, "ready");
  assert.equal(middle.schedule[1].chosen!.from, 59);
  const settled = await preview(inputs, 35);
  assert.equal(settled.checked[0].state, "ready");
  assert.deepEqual(settled.checked[0].items.find(row => row.object === "Dish")!.agreement,
    { kind: "advisory", id: "FixedDish", minute: 30 });
  assert.equal(settled.schedule[0].state, "scheduled");
});

test("diverging same-minute instructions leave the basis unclear without blocking other books", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [
    weighing("ScaleA", "Dish", "BoxN", 500, 20),
    weighing("ScaleB", "Dish", "BoxN", 640, 20),
  ]);
  const report = await preview(inputs, 35);
  const slate = report.checked[0];
  assert.equal(slate.state, "objects_held");
  const dish = slate.items.find(row => row.object === "Dish")!;
  assert.equal(dish.state, "basis");
  assert.deepEqual(dish.disputed, ["ScaleA", "ScaleB"]);
  assert.equal(dish.agreement, undefined);
  assert.equal(slate.items.find(row => row.object === "Brick")!.state, "accepted");
  assert.equal(report.schedule[0].state, "not_ready");
  assert.equal(report.checked[1].state, "ready");
  assert.equal(report.schedule[1].chosen!.from, 59);
});

test("a piece heavier than its new instruction is held as truly overweight", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [weighing("StrictDish", "Dish", "BoxN", 480, 20, { tolerance: 5 })]);
  const report = await preview(inputs, 35);
  const dish = report.checked[0].items.find(row => row.object === "Dish")!;
  assert.equal(dish.state, "mass");
  assert.deepEqual(dish.agreement, { kind: "advisory", id: "StrictDish", minute: 20 });
  assert.equal(report.checked[0].state, "objects_held");
});

test("a retransmitted entry with altered content disputes the basis", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [
    weighing("Scale", "Dish", "BoxN", 500, 20),
    weighing("Scale", "Dish", "BoxN", 510, 30),
  ]);
  const report = await preview(inputs, 35);
  const dish = report.checked[0].items.find(row => row.object === "Dish")!;
  assert.equal(dish.state, "basis");
  assert.deepEqual(dish.disputed, ["Scale"]);
});

test("instructions from another museum, another book's object or another crate do not apply", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [
    weighing("Foreign", "Dish", "BoxN", 900, 20, { lender: "East" }),
    weighing("OtherBook", "StampA", "BoxN", 900, 22),
    weighing("OtherCrate", "Dish", "BoxE", 900, 24),
  ]);
  const report = await preview(inputs, 35);
  assert.equal(report.checked[0].state, "ready");
  assert.deepEqual(report.checked[0].items.find(row => row.object === "Dish")!.agreement, { kind: "catalog" });
});

test("a signed report keeps its original-period conclusions no matter what instructions arrive later", async t => {
  const f = await fixture();
  t.after(f.close);
  const inputs = await withAdvisories(f, [
    weighing("EarlyDish", "Dish", "BoxN", 500, 20),
    weighing("LateDish", "Dish", "BoxN", 900, 40),
  ]);
  const archive = f.path("signed.json");
  const issued = await issue(inputs, 35, archive);
  assert.equal(issued.report.checked[0].state, "ready");
  assert.deepEqual(issued.report.checked[0].items.find(row => row.object === "Dish")!.agreement,
    { kind: "advisory", id: "EarlyDish", minute: 20 });
  const later = await preview(inputs, 45);
  assert.equal(later.checked[0].state, "objects_held");
  assert.equal(later.checked[0].items.find(row => row.object === "Dish")!.state, "mass");
  assert.equal((await verify(inputs, archive)).verified, true);
  const dish = await trace(archive, inputs.inventory, "Slate", "Dish");
  assert.match(Buffer.from(dish.originalBase64, "base64").toString(), /瓷盘/);
  assert.equal((await verify(inputs, archive)).verified, true);
});
