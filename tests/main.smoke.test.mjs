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
for (const f of ["main.js", "machine.js"]) fs.copyFileSync(path.join(root, "CustomPiston_BP/scripts", f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.writeFileSync(path.join(tmp, "node_modules/@minecraft/server/package.json"), '{"name":"@minecraft/server","type":"module","main":"index.js"}');

// ---- mock of the parts of @minecraft/server that main.js touches ----
const mock = (globalThis.__mock = { tick: 0, powered: false, cells: new Map(), props: new Map(), quirkUntil: -1, registered: undefined, entities: [] });
fs.writeFileSync(
  path.join(tmp, "node_modules/@minecraft/server/index.js"),
  `
const m = globalThis.__mock;
const k = (x, y, z) => x + "," + y + "," + z;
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
      if (p.typeId === "custom:piston_block" && was === p.typeId) m.quirkUntil = m.tick + 1;
    },
    setType(id) { this.setPermutation(perm(id)); if (id === "minecraft:air") m.cells.delete(key); },
    getComponent(name) {
      if (name !== "minecraft:dynamic_properties" || this.typeId !== "custom:piston_block") return undefined;
      if (!m.props.has(key)) m.props.set(key, new Map());
      const p = m.props.get(key);
      return { get: (n) => p.get(n), set: (n, v) => void p.set(n, v) };
    },
    getRedstonePower() {
      if (this.typeId === "minecraft:lever") return m.powered ? 15 : 0;
      if (this.typeId === "custom:piston_block") return m.tick <= m.quirkUntil ? undefined : (m.powered ? 15 : 0);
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

function setup({ stone = true } = {}) {
  mock.tick = 0; mock.powered = false; mock.cells.clear(); mock.props.clear(); mock.entities.length = 0; mock.quirkUntil = -1; logs.length = 0;
  mock.cells.set("0,0,0", lib.BlockPermutation.resolve("custom:piston_block", { "minecraft:facing_direction": "west", "custom:sticky": true, "custom:extended": false }));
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
  assert.equal(mock.cells.get("0,0,0").getState("custom:extended"), false, `${n}-tick pulse leaves the piston retracted`);
  assert.equal(mock.entities.filter((e) => e.valid).length, 0, "no arm entity is left behind");
}

// A held pulse ends extended with the head placed and the stone pushed.
runPulse(100, 20);
assert.equal(mock.cells.get("1,0,0")?.typeId, "custom:piston_arm_block");
assert.deepEqual(stoneAt(), [2]);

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

console.warn = origWarn;
console.log("main.js smoke tests passed");
