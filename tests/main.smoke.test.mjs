// Run with:  node tests/main.smoke.test.mjs
// Loads the real CustomPiston_BP/scripts/main.js against a tiny mock of @minecraft/server
// (one sticky piston at x=0 facing +x, a lever behind it, a stone in front) and drives its
// onTick handler. This catches wiring mistakes (undefined names, wrong state handling); it is
// not a substitute for testing in the game.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "piston-smoke-"));
fs.mkdirSync(path.join(tmp, "node_modules/@minecraft/server"), { recursive: true });
for (const f of fs.readdirSync(path.join(root, "CustomPiston_BP/scripts")).filter((f) => f.endsWith(".js"))) {
  fs.copyFileSync(path.join(root, "CustomPiston_BP/scripts", f), path.join(tmp, f));
}
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.writeFileSync(path.join(tmp, "node_modules/@minecraft/server/package.json"), '{"name":"@minecraft/server","type":"module","main":"index.js"}');

// ---- mock of the parts of @minecraft/server that main.js touches ----
const mock = (globalThis.__mock = { tick: 0, powered: false, cells: new Map(), props: new Map(), quirkUntil: -1, registered: undefined, entities: [] });
fs.writeFileSync(
  path.join(tmp, "node_modules/@minecraft/server/index.js"),
  `
const m = globalThis.__mock;
const k = (x, y, z) => x + "," + y + "," + z;
const isPiston = (id) => id === "custom:piston_block" || id === "custom:sticky_piston_block";
const perm = (typeId, states = {}) => ({ typeId, states, getState: (n) => states[n], withState: (n, v) => perm(typeId, { ...states, [n]: v }) });
export const BlockPermutation = { resolve: (id, states) => perm(id, states) };
export const system = {
  get currentTick() { return m.tick; },
  runTimeout() { throw new Error("timers must not be used"); },
  beforeEvents: { startup: { subscribe: (cb) => cb({ blockComponentRegistry: { registerCustomComponent: (n, c) => (m.registered ??= {})[n] = c } }) } },
};
export const world = { getEntity: (id) => m.entities.find((e) => e.id === id) };
const dimension = {
  id: "overworld",
  getBlock: (l) => block(l.x, l.y, l.z),
  spawnEntity(type, loc) { const e = { id: "e" + m.entities.length, type, loc, valid: true, isValid: () => e.valid, teleport(l) { e.loc = l; }, remove() { e.valid = false; }, setRotation() {}, setProperty() {}, triggerEvent() {} }; m.entities.push(e); return e; },
  playSound() {},
  runCommand(c) { const [, x, y, z] = c.split(" "); m.cells.delete(k(+x, +y, +z)); m.props.delete(k(+x, +y, +z)); },
};
export function block(x, y, z) {
  const key = k(x, y, z);
  const cell = () => m.cells.get(key) ?? perm("minecraft:air");
  const b = {
    location: { x, y, z }, dimension,
    get typeId() { return cell().typeId; },
    get permutation() { return cell(); },
    get isAir() { return cell().typeId === "minecraft:air"; },
    isLiquid: false,
    offset: (v) => block(x + v.x, y + v.y, z + v.z),
    above: () => block(x, y + 1, z),
    hasComponent: () => false,
    setPermutation(p) {
      const was = cell().typeId;
      if (p.typeId !== was) m.props.delete(key); // a new block gets a new block entity
      m.cells.set(key, p);
      if (isPiston(p.typeId) && was === p.typeId) m.quirkUntil = m.tick + 1;
    },
    setType(id) { this.setPermutation(perm(id)); if (id === "minecraft:air") m.cells.delete(key); },
    getComponent(name) {
      if (name !== "minecraft:dynamic_properties" || !isPiston(this.typeId)) return undefined;
      if (!m.props.has(key)) m.props.set(key, new Map());
      const p = m.props.get(key);
      return { get: (n) => p.get(n), set: (n, v) => void p.set(n, v) };
    },
    getRedstonePower() {
      if (this.typeId === "minecraft:lever") return m.powered ? 15 : 0;
      if (this.typeId === "minecraft:powered_repeater") return 15;
      if (isPiston(this.typeId)) return m.tick <= m.quirkUntil ? undefined : (m.powered ? 15 : 0);
      return undefined;
    },
  };
  return b;
}
`
);

const lib = await import("file://" + path.join(tmp, "node_modules/@minecraft/server/index.js"));
await import(pathToFileURL(path.join(tmp, "main.js")).href);
const comp = mock.registered["custom:piston_toggle"];
const origWarn = console.warn;
const logs = [];
console.warn = (m) => logs.push(String(m));

const STATE = "custom:piston_state";
const typeAt = (x, y = 0, z = 0) => mock.cells.get(`${x},${y},${z}`)?.typeId;

function setup({ stone = true } = {}) {
  mock.tick = 0; mock.powered = false; mock.cells.clear(); mock.props.clear(); mock.entities.length = 0; mock.quirkUntil = -1; logs.length = 0;
  mock.cells.set("0,0,0", lib.BlockPermutation.resolve("custom:sticky_piston_block", { "minecraft:facing_direction": "west", [STATE]: "retracted" }));
  mock.cells.set("-1,0,0", lib.BlockPermutation.resolve("minecraft:lever"));
  if (stone) mock.cells.set("1,0,0", lib.BlockPermutation.resolve("minecraft:stone"));
}
const stoneAt = () => [...mock.cells].filter(([, p]) => p.typeId === "minecraft:stone").map(([key]) => +key.split(",")[0]);
const runPulse = (n, ticks = 30) => {
  setup();
  for (let t = 0; t < ticks; t++) {
    mock.tick = t;
    mock.powered = t < n;
    comp.onTick({ block: lib.block(0, 0, 0) });
  }
};

// Pulse lengths through the real glue code: 1-2 spit, 3+ pull.
for (let n = 1; n <= 6; n++) {
  runPulse(n);
  const expected = n <= 2 ? [2] : [1];
  assert.deepEqual(stoneAt(), expected, `${n}-tick pulse\n` + logs.join("\n"));
  assert.equal(mock.cells.get("0,0,0").getState(STATE), "retracted", `${n}-tick pulse leaves the piston retracted`);
  assert.equal(mock.entities.filter((e) => e.valid).length, 0, "no arm entity is left behind");
}

// A held pulse ends extended with the head placed and the stone pushed, and stays that way: the
// block state writes at the landing must not make the unreliable power reading retract it.
runPulse(100, 20);
assert.equal(mock.cells.get("1,0,0")?.typeId, "custom:piston_arm_block");
assert.deepEqual(stoneAt(), [2]);
assert.equal(mock.cells.get("0,0,0").getState(STATE), "extended");

// The block state follows the movement: retracted, moving while the arm entity animates, extended
// once the head landed, moving again while it slides home, retracted at the end.
{
  setup();
  const seen = [];
  for (let t = 0; t < 20; t++) {
    mock.tick = t;
    mock.powered = t >= 1 && t < 8;
    comp.onTick({ block: lib.block(0, 0, 0) });
    seen.push(mock.cells.get("0,0,0").getState(STATE));
  }
  const compact = seen.filter((s, i) => i === 0 || s !== seen[i - 1]);
  assert.deepEqual(compact, ["retracted", "moving", "extended", "moving", "retracted"], seen.join(",") + "\n" + logs.join("\n"));
}

// State survives a reload: a second instance of main.js (fresh in-memory records) takes over mid-pulse
// and carries on from the block entity alone.
{
  setup();
  let active = comp;
  for (let t = 0; t < 40; t++) {
    mock.tick = t;
    mock.powered = t < 3; // 3-tick pulse -> pull
    if (t === 2) {
      await import(pathToFileURL(path.join(tmp, "main.js")).href + "?reload");
      active = mock.registered["custom:piston_toggle"];
    }
    active.onTick({ block: lib.block(0, 0, 0) });
  }
  assert.deepEqual(stoneAt(), [1], "reload mid-extension\n" + logs.join("\n"));
}

// Slime drags its neighbors along like Java: the stone on top and the one at the side come with it,
// and a held pulse pushes all three, a 3-tick pulse pulls all three back.
{
  const stone = lib.BlockPermutation.resolve("minecraft:stone");
  const slime = lib.BlockPermutation.resolve("minecraft:slime");
  const build = () => {
    setup({ stone: false });
    mock.cells.set("1,0,0", slime);
    mock.cells.set("1,1,0", stone);
    mock.cells.set("1,0,1", stone);
  };
  const run = (n, ticks) => {
    for (let t = 0; t < ticks; t++) {
      mock.tick = t;
      mock.powered = t < n;
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
  };

  build();
  run(100, 20);
  assert.deepEqual([typeAt(2), typeAt(2, 1), typeAt(2, 0, 1), typeAt(1)], ["minecraft:slime", "minecraft:stone", "minecraft:stone", "custom:piston_arm_block"], "slime pushed with its neighbors\n" + logs.join("\n"));
  assert.deepEqual([typeAt(1, 1), typeAt(1, 0, 1)], [undefined, undefined], "the old cells are empty");

  build();
  run(3, 30);
  assert.deepEqual([typeAt(1), typeAt(1, 1), typeAt(1, 0, 1)], ["minecraft:slime", "minecraft:stone", "minecraft:stone"], "slime pulled back with its neighbors\n" + logs.join("\n"));
  assert.deepEqual([typeAt(2), typeAt(2, 1), typeAt(2, 0, 1)], [undefined, undefined, undefined], "nothing is left behind");

  // An obsidian block next to the slime is simply left behind.
  build();
  mock.cells.set("1,-1,0", lib.BlockPermutation.resolve("minecraft:obsidian"));
  run(100, 20);
  assert.equal(typeAt(2), "minecraft:slime", "obsidian does not stop the slime");
  assert.equal(typeAt(1, -1), "minecraft:obsidian", "obsidian stays");

  // A stuck block that cannot move blocks the whole push.
  build();
  mock.cells.set("2,1,0", lib.BlockPermutation.resolve("minecraft:obsidian"));
  run(100, 20);
  assert.equal(typeAt(1), "minecraft:slime", "blocked push leaves everything in place");
  assert.equal(mock.cells.get("0,0,0").getState(STATE), "retracted");
}

// Quasi-connectivity only counts components that really output into the block above the piston. A
// powered repeater next to that block powers the piston when it points at the block, not otherwise.
{
  const repeater = (cardinal) => lib.BlockPermutation.resolve("minecraft:powered_repeater", { "minecraft:cardinal_direction": cardinal });
  const run = (cardinal) => {
    setup({ stone: false });
    mock.cells.set("0,1,0", lib.BlockPermutation.resolve("minecraft:stone")); // the block above the piston
    mock.cells.set("0,1,1", repeater(cardinal)); // south of it
    for (let t = 0; t < 12; t++) {
      mock.tick = t;
      if (t === 0) comp.onPlace({ block: lib.block(0, 0, 0) });
      if (t === 1) comp.onNeighborChanged({ block: lib.block(0, 0, 0), getChanges: () => [] });
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    return mock.cells.get("0,0,0").getState(STATE);
  };
  // cardinal_direction runs from the output side to the input side: "south" outputs north, into the block.
  assert.equal(run("north"), "retracted", "a repeater pointing away from the block above does not power the piston\n" + logs.join("\n"));
  assert.equal(run("south"), "extended", "a repeater pointing into the block above powers the piston\n" + logs.join("\n"));
}

// Right clicking only moves a piston in debug mode, which the debug stick toggles (off by default).
{
  setup();
  const player = (item) => ({ isSneaking: false, getComponent: () => ({ getEquipment: () => item && { typeId: item } }) });
  const click = (item) => comp.onPlayerInteract({ block: lib.block(0, 0, 0), player: player(item) });
  let t = 0;
  const run = () => {
    for (let i = 0; i < 10; i++) {
      mock.tick = t++;
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    return mock.cells.get("0,0,0").getState(STATE);
  };
  click();
  assert.equal(run(), "retracted", "no manual push without debug mode");
  click("debugstick:debug_stick");
  click();
  assert.equal(run(), "extended", "manual push in debug mode\n" + logs.join("\n"));
  click("debugstick:debug_stick");
  assert.equal(run(), "retracted", "turning debug mode off drops manual power\n" + logs.join("\n"));
}

console.warn = origWarn;
console.log("main.js smoke tests passed");
