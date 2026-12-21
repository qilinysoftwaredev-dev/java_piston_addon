// Run with:  node tests/structure.test.mjs
// Checks resolveStructure against the rules of Java's PistonStructureResolver, on a tiny map of
// cells. Piston base at 0,0,0. Legend: B stone, S slime, H honey, O obsidian, F flower (destroyed),
// . air.
import assert from "node:assert/strict";
import { PUSH_LIMIT, resolveStructure } from "../CustomPiston_BP/scripts/structure.js";

const CELLS = {
  B: { kind: "normal" },
  S: { kind: "normal", sticky: "slime" },
  H: { kind: "normal", sticky: "honey" },
  O: { kind: "block" },
  F: { kind: "destroy" },
  ".": { kind: "air" },
};

function worldOf(cells) {
  const map = new Map(Object.entries(cells));
  return { at: ({ x, y, z }) => CELLS[map.get(`${x},${y},${z}`) ?? "."] };
}

const sorted = (list) => list.map(({ x, y, z }) => `${x},${y},${z}`).sort();
const base = { x: 0, y: 0, z: 0 };
const push = (cells, facing = "east", extending = true) => resolveStructure(worldOf(cells), base, facing, extending);

// A plain line is pushed up to the first empty cell.
{
  const r = push({ "1,0,0": "B", "2,0,0": "B" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,0,0", "2,0,0"]);
}

// Nothing in front: nothing to move, still fine.
assert.deepEqual(push({}), { ok: true, push: [], destroy: [] });

// The limit is 12 blocks in a line.
{
  const line = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${i + 1},0,0`, "B"]));
  assert.equal(PUSH_LIMIT, 12);
  assert.equal(push(line(12)).ok, true);
  assert.equal(push(line(12)).push.length, 12);
  assert.equal(push(line(13)).ok, false);
}

// Something that cannot move at the end of the line blocks the push.
assert.equal(push({ "1,0,0": "B", "2,0,0": "O" }).ok, false);

// Slime drags every neighbor around it along, in all four directions across the push axis.
{
  const r = push({ "1,0,0": "S", "1,1,0": "B", "1,-1,0": "B", "1,0,1": "B", "1,0,-1": "B" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,-1,0", "1,0,-1", "1,0,0", "1,0,1", "1,1,0"]);
}

// A plain block does not drag its neighbors.
{
  const r = push({ "1,0,0": "B", "1,1,0": "B" });
  assert.deepEqual(sorted(r.push), ["1,0,0"]);
}

// Honey sticks too, but slime and honey do not stick to each other.
{
  assert.deepEqual(sorted(push({ "1,0,0": "H", "1,1,0": "B" }).push), ["1,0,0", "1,1,0"]);
  assert.deepEqual(sorted(push({ "1,0,0": "S", "1,1,0": "H" }).push), ["1,0,0"]);
  assert.deepEqual(sorted(push({ "1,0,0": "H", "1,1,0": "S" }).push), ["1,0,0"]);
  assert.deepEqual(sorted(push({ "1,0,0": "S", "1,1,0": "S" }).push), ["1,0,0", "1,1,0"]);
}

// A neighbor that cannot move is left behind, it does not stop the slime.
{
  const r = push({ "1,0,0": "S", "1,1,0": "O" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,0,0"]);
}

// But a dragged block whose own line is blocked blocks everything.
assert.equal(push({ "1,0,0": "S", "1,1,0": "B", "2,1,0": "O" }).ok, false);

// A dragged block pushes the blocks in front of it too, and a slime among them drags its own neighbors.
{
  const r = push({ "1,0,0": "S", "1,1,0": "B", "2,1,0": "S", "2,2,0": "B" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,0,0", "1,1,0", "2,1,0", "2,2,0"]);
}

// A 2x2 block of slime and stone moves as a whole.
{
  const r = push({ "1,0,0": "S", "1,1,0": "S", "2,0,0": "B", "2,1,0": "B" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,0,0", "1,1,0", "2,0,0", "2,1,0"]);
}

// The 12 block limit counts the dragged blocks: 5 slime neighbors plus a line too long fails.
{
  const cells = { "1,0,0": "S", "1,1,0": "B", "1,-1,0": "B", "1,0,1": "B", "1,0,-1": "B" };
  for (let x = 2; x <= 8; x++) cells[`${x},0,0`] = "B"; // 5 + 7 = 12
  assert.equal(push(cells).ok, true);
  cells["9,0,0"] = "B"; // 13
  assert.equal(push(cells).ok, false);
}

// The piston base is never dragged along, even when it touches slime.
{
  const r = push({ "1,0,0": "S", "0,1,0": "B" });
  assert.deepEqual(sorted(r.push), ["1,0,0"]);
}

// Destroyed blocks (flowers, liquids) end a line and are destroyed, not moved.
{
  const r = push({ "1,0,0": "B", "2,0,0": "F" });
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["1,0,0"]);
  assert.deepEqual(sorted(r.destroy), ["2,0,0"]);
  const r2 = push({ "1,0,0": "F" });
  assert.deepEqual(r2, { ok: true, push: [], destroy: [{ x: 1, y: 0, z: 0 }] });
}

// A destroyable block is not dragged by slime, only destroyed when something moves into it.
{
  const r = push({ "1,0,0": "S", "1,1,0": "F" });
  assert.deepEqual(sorted(r.push), ["1,0,0"]);
  assert.deepEqual(r.destroy, []);
}

// Works in every direction.
{
  const r = resolveStructure(worldOf({ "0,1,0": "S", "1,1,0": "B", "0,2,0": "B" }), base, "up", true);
  assert.deepEqual(sorted(r.push), ["0,1,0", "0,2,0", "1,1,0"]);
}

// Pulling (sticky piston retracting): the block two cells out comes one step toward the piston.
{
  const r = push({ "2,0,0": "B", "3,0,0": "B" }, "east", false);
  assert.equal(r.ok, true);
  assert.deepEqual(sorted(r.push), ["2,0,0"], "a plain block behind a plain block stays");
  const slime = push({ "2,0,0": "S", "2,1,0": "B", "3,0,0": "B" }, "east", false);
  assert.equal(slime.ok, true);
  assert.deepEqual(sorted(slime.push), ["2,0,0", "2,1,0", "3,0,0"], "slime pulls its neighbors and what is behind it");
  assert.deepEqual(push({}, "east", false), { ok: true, push: [], destroy: [] });
  assert.equal(push({ "2,0,0": "F" }, "east", false).ok, false, "a flower is not pulled");
  assert.equal(push({ "2,0,0": "O" }, "east", false).ok, false, "an immovable block is not pulled");
  assert.equal(push({ "2,0,0": "S", "2,1,0": "B", "1,1,0": "O" }, "east", false).ok, false, "a stuck block that cannot follow blocks the pull");
}

console.log("structure tests passed");
