// Run with:  node tests/main.smoke.test.mjs
// Loads the real Java Pistons BP/scripts/main.js against a tiny mock of @minecraft/server
// (mostly one sticky piston at x=0 facing +x, a lever behind it, a stone in front) and drives its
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
for (const f of fs.readdirSync(path.join(root, "Java Pistons BP/scripts")).filter((f) => f.endsWith(".js"))) {
  fs.copyFileSync(path.join(root, "Java Pistons BP/scripts", f), path.join(tmp, f));
}
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.writeFileSync(path.join(tmp, "node_modules/@minecraft/server/package.json"), '{"name":"@minecraft/server","type":"module","main":"index.js"}');

// ---- mock of the parts of @minecraft/server that main.js touches ----
const mock = (globalThis.__mock = { tick: 0, powered: false, cells: new Map(), props: new Map(), quirk: new Map(), registered: undefined, entities: [], drops: [], interact: [] });
fs.writeFileSync(
  path.join(tmp, "node_modules/@minecraft/server/index.js"),
  `
const m = globalThis.__mock;
const k = (x, y, z) => x + "," + y + "," + z;
const isPiston = (id) => id === "java_pistons:piston_block" || id === "java_pistons:sticky_piston_block";
const perm = (typeId, states = {}) => ({ typeId, states, getState: (n) => states[n], withState: (n, v) => perm(typeId, { ...states, [n]: v }) });
export const BlockPermutation = { resolve: (id, states) => perm(id, states) };
export const system = {
  get currentTick() { return m.tick; },
  run(fn) { fn(); },
  runTimeout() { throw new Error("timers must not be used"); },
  beforeEvents: { startup: { subscribe: (cb) => cb({ blockComponentRegistry: { registerCustomComponent: (n, c) => (m.registered ??= {})[n] = c } }) } },
};
export const world = {
  getEntity: (id) => m.entities.find((e) => e.id === id),
  beforeEvents: { playerInteractWithBlock: { subscribe: (cb) => m.interact.push(cb) } },
};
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
    setPermutation(p) {
      const was = cell().typeId;
      if (p.typeId !== was) m.props.delete(key); // a new block gets a new block entity
      m.cells.set(key, p);
      if (isPiston(p.typeId) && was === p.typeId) m.quirk.set(key, m.tick + 1);
    },
    setType(id) {
      this.setPermutation(perm(id));
      if (id !== "minecraft:air") return;
      m.cells.delete(key);
      // A rail loses its support and drops.
      const above = k(x, y + 1, z);
      if (m.cells.get(above)?.typeId === "minecraft:rail") { m.cells.delete(above); m.drops.push("rail"); }
    },
    getComponent(name) {
      if (name !== "minecraft:dynamic_properties" || !isPiston(this.typeId)) return undefined;
      if (!m.props.has(key)) m.props.set(key, new Map());
      const p = m.props.get(key);
      return { get: (n) => p.get(n), set: (n, v) => void p.set(n, v) };
    },
    getRedstonePower() {
      // A lever follows its own "on" state, or else the test's global switch.
      if (this.typeId === "minecraft:lever") return (cell().states.on ?? m.powered) ? 15 : 0;
      if (["minecraft:redstone_block", "minecraft:powered_repeater", "minecraft:redstone_wire"].includes(this.typeId)) return 15;
      if (!isPiston(this.typeId)) return undefined;
      if (m.tick <= (m.quirk.get(key) ?? -1)) return undefined;
      const sides = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
      return sides.some(([a, b2, c]) => { const n = block(x + a, y + b2, z + c); return n.typeId === "minecraft:lever" && n.getRedstonePower() > 0; }) ? 15 : 0;
    },
  };
  return b;
}
`
);

const lib = await import("file://" + path.join(tmp, "node_modules/@minecraft/server/index.js"));
await import(pathToFileURL(path.join(tmp, "main.js")).href);
const comp = mock.registered["java_pistons:piston_toggle"];
const armComp = mock.registered["java_pistons:piston_arm"];
const origWarn = console.warn;
const logs = [];
console.warn = (m) => logs.push(String(m));

const STATE = "java_pistons:piston_state";
const typeAt = (x, y = 0, z = 0) => mock.cells.get(`${x},${y},${z}`)?.typeId;
const stateAt = (x, y = 0, z = 0) => mock.cells.get(`${x},${y},${z}`)?.getState(STATE);
const put = (key, id, states = {}) => mock.cells.set(key, lib.BlockPermutation.resolve(id, states));
// `facing` is the block's facing state: the head points the opposite way.
const putPiston = (key, facing) => put(key, "java_pistons:sticky_piston_block", { "minecraft:facing_direction": facing, [STATE]: "retracted" });

function setup({ stone = true } = {}) {
  mock.tick = 0; mock.powered = false; mock.cells.clear(); mock.props.clear(); mock.entities.length = 0; mock.quirk.clear(); mock.drops.length = 0; logs.length = 0;
  putPiston("0,0,0", "west");
  put("-1,0,0", "minecraft:lever");
  if (stone) put("1,0,0", "minecraft:stone");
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
  assert.equal(stateAt(0), "retracted", `${n}-tick pulse leaves the piston retracted`);
  assert.equal(mock.entities.filter((e) => e.valid).length, 0, "no arm entity is left behind");
  assert.notEqual(typeAt(1), "java_pistons:piston_arm_block", "no head is left behind");
}

// A held pulse ends extended with the head placed and the stone pushed, and stays that way: the
// block state writes at the landing must not make the unreliable power reading retract it.
runPulse(100, 20);
assert.equal(typeAt(1), "java_pistons:piston_arm_block");
assert.deepEqual(stoneAt(), [2]);
assert.equal(stateAt(0), "extended");

// While the arm entity is on its way an invisible head already claims the front cell.
{
  setup();
  const landed = [];
  for (let t = 0; t < 5; t++) {
    mock.tick = t;
    mock.powered = true;
    comp.onTick({ block: lib.block(0, 0, 0) });
    if (typeAt(1) === "java_pistons:piston_arm_block") landed.push(mock.cells.get("1,0,0").getState("java_pistons:landed"));
  }
  assert.deepEqual(landed, [false, false, true, true], logs.join("\n"));
}

// The block state follows the movement: retracted, moving while the arm entity animates, extended
// once the head landed, moving again while it slides home, retracted at the end.
{
  setup();
  const seen = [];
  for (let t = 0; t < 20; t++) {
    mock.tick = t;
    mock.powered = t >= 1 && t < 8;
    comp.onTick({ block: lib.block(0, 0, 0) });
    seen.push(stateAt(0));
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
      active = mock.registered["java_pistons:piston_toggle"];
    }
    active.onTick({ block: lib.block(0, 0, 0) });
  }
  assert.deepEqual(stoneAt(), [1], "reload mid-extension\n" + logs.join("\n"));
}

// Slime drags its neighbors along like Java: the stone on top and the one at the side come with it,
// and a held pulse pushes all three, a 3-tick pulse pulls all three back.
{
  const build = () => {
    setup({ stone: false });
    put("1,0,0", "minecraft:slime");
    put("1,1,0", "minecraft:stone");
    put("1,0,1", "minecraft:stone");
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
  assert.deepEqual([typeAt(2), typeAt(2, 1), typeAt(2, 0, 1), typeAt(1)], ["minecraft:slime", "minecraft:stone", "minecraft:stone", "java_pistons:piston_arm_block"], "slime pushed with its neighbors\n" + logs.join("\n"));
  assert.deepEqual([typeAt(1, 1), typeAt(1, 0, 1)], [undefined, undefined], "the old cells are empty");

  build();
  run(3, 30);
  assert.deepEqual([typeAt(1), typeAt(1, 1), typeAt(1, 0, 1)], ["minecraft:slime", "minecraft:stone", "minecraft:stone"], "slime pulled back with its neighbors\n" + logs.join("\n"));
  assert.deepEqual([typeAt(2), typeAt(2, 1), typeAt(2, 0, 1)], [undefined, undefined, undefined], "nothing is left behind");

  // An obsidian block next to the slime is simply left behind.
  build();
  put("1,-1,0", "minecraft:obsidian");
  run(100, 20);
  assert.equal(typeAt(2), "minecraft:slime", "obsidian does not stop the slime");
  assert.equal(typeAt(1, -1), "minecraft:obsidian", "obsidian stays");

  // A stuck block that cannot move blocks the whole push.
  build();
  put("2,1,0", "minecraft:obsidian");
  run(100, 20);
  assert.equal(typeAt(1), "minecraft:slime", "blocked push leaves everything in place");
  assert.equal(stateAt(0), "retracted");
}

// Signs have a block entity: immovable. Doors are destroyed instead of moved.
{
  for (const [id, expected] of [["minecraft:standing_sign", "retracted"], ["minecraft:wooden_door", "extended"]]) {
    setup({ stone: false });
    put("1,0,0", id);
    for (let t = 0; t < 10; t++) {
      mock.tick = t;
      mock.powered = true;
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    assert.equal(stateAt(0), expected, id);
    assert.equal(typeAt(2), undefined, `${id} is not moved`);
  }
}

// A rail on a pushed block moves with it: no dropped item and no duplicate.
{
  setup({ stone: false });
  putPiston("0,0,0", "down"); // head up
  put("0,1,0", "minecraft:stone");
  put("0,2,0", "minecraft:rail");
  for (let t = 0; t < 10; t++) {
    mock.tick = t;
    mock.powered = true;
    comp.onTick({ block: lib.block(0, 0, 0) });
  }
  assert.deepEqual([typeAt(0, 2), typeAt(0, 3)], ["minecraft:stone", "minecraft:rail"], logs.join("\n"));
  assert.deepEqual(mock.drops, []);
}

// The head face takes no power.
{
  setup({ stone: false });
  mock.cells.delete("-1,0,0");
  put("1,0,0", "minecraft:lever");
  for (let t = 0; t < 10; t++) {
    mock.tick = t;
    mock.powered = true;
    comp.onTick({ block: lib.block(0, 0, 0) });
  }
  assert.equal(stateAt(0), "retracted", logs.join("\n"));
  assert.equal(typeAt(1), "minecraft:lever", "the piston never fired into the lever");
}

// Java updates a piston when a lever on top of the block above it is flipped (no neighbor event
// here), but not when a redstone block is put there: that one stays a BUD.
{
  for (const [source, expected] of [["minecraft:lever", "extended"], ["minecraft:redstone_block", "retracted"]]) {
    setup({ stone: false });
    put("0,1,0", "minecraft:glass");
    if (source === "minecraft:lever") put("0,2,0", source, { on: false, lever_direction: "up_east_west" });
    for (let t = 0; t < 12; t++) {
      mock.tick = t;
      if (t === 3) put("0,2,0", source, { on: true, lever_direction: "up_east_west" });
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    assert.equal(stateAt(0), expected, source + "\n" + logs.join("\n"));
  }
}

// A strongly or weakly powered block next to the piston powers it, steadily (no flicker).
{
  const cases = {
    strong: () => {
      put("0,-1,0", "minecraft:stone");
      put("0,-2,0", "minecraft:lever", { on: true, lever_direction: "down_east_west" });
    },
    weak: () => {
      put("0,0,1", "minecraft:stone");
      put("0,1,1", "minecraft:redstone_wire");
    },
  };
  for (const [name, build] of Object.entries(cases)) {
    setup({ stone: false });
    build();
    const seen = [];
    for (let t = 0; t < 20; t++) {
      mock.tick = t;
      comp.onTick({ block: lib.block(0, 0, 0) });
      seen.push(stateAt(0));
    }
    const compact = seen.filter((s, i) => i === 0 || s !== seen[i - 1]);
    assert.deepEqual(compact, ["retracted", "moving", "extended"], name + " powered block\n" + logs.join("\n"));
  }
}

// Several pistons: the result does not depend on the order their ticks run in.
const runPair = (build, keys, ticks, each) => {
  const results = [];
  for (const order of [keys, [...keys].reverse()]) {
    setup({ stone: false });
    mock.cells.clear();
    build();
    const snapshots = [];
    for (let t = 0; t < ticks; t++) {
      mock.tick = t;
      mock.powered = true;
      for (const [x, y, z] of order) comp.onTick({ block: lib.block(x, y, z) });
      snapshots.push(each());
    }
    results.push(snapshots);
  }
  assert.deepEqual(results[0], results[1], "tick order changed the result\n" + logs.join("\n"));
  return results[0];
};

// Two pistons facing each other across one empty cell: one extends, the other waits. No head is
// shared or lost.
{
  const snapshots = runPair(
    () => {
      putPiston("0,0,0", "west");
      put("-1,0,0", "minecraft:lever");
      putPiston("2,0,0", "east");
      put("3,0,0", "minecraft:lever");
    },
    [[0, 0, 0], [2, 0, 0]],
    12,
    () => [stateAt(0), stateAt(2), typeAt(1)]
  );
  assert.deepEqual(snapshots.at(-1), ["extended", "retracted", "java_pistons:piston_arm_block"]);
}

// A block that one piston is still moving cannot be moved by a second one until it has arrived.
{
  const snapshots = runPair(
    () => {
      putPiston("0,0,0", "west");
      put("-1,0,0", "minecraft:lever");
      put("1,0,0", "minecraft:stone");
      putPiston("2,0,1", "south"); // head north, into (2,0,0)
      put("2,0,2", "minecraft:lever");
    },
    [[0, 0, 0], [2, 0, 1]],
    12,
    () => [typeAt(2, 0, 0), typeAt(2, 0, -1)]
  );
  const arrived = snapshots.findIndex(([a]) => a === "minecraft:stone");
  const pushedOn = snapshots.findIndex(([, b]) => b === "minecraft:stone");
  assert.equal(pushedOn - arrived, 3, "pushed on only after the 2-tick movement\n" + logs.join("\n"));
}

// A head whose piston disappeared removes itself.
{
  runPulse(100, 10);
  mock.cells.delete("0,0,0");
  armComp.onNeighborChanged({ block: lib.block(1, 0, 0) });
  assert.equal(typeAt(1), undefined);
}

// Quasi-connectivity only counts components that really output into the block above the piston. A
// powered repeater next to that block powers the piston when it points at the block, not otherwise.
{
  const repeater = (cardinal) => lib.BlockPermutation.resolve("minecraft:powered_repeater", { "minecraft:cardinal_direction": cardinal });
  const run = (cardinal) => {
    setup({ stone: false });
    put("0,1,0", "minecraft:stone"); // the block above the piston
    mock.cells.set("0,1,1", repeater(cardinal)); // south of it
    for (let t = 0; t < 12; t++) {
      mock.tick = t;
      if (t === 0) comp.onPlace({ block: lib.block(0, 0, 0) });
      if (t === 1) comp.onNeighborChanged({ block: lib.block(0, 0, 0), getChanges: () => [] });
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    return stateAt(0);
  };
  // cardinal_direction runs from the output side to the input side: "south" outputs north, into the block.
  assert.equal(run("north"), "retracted", "a repeater pointing away from the block above does not power the piston\n" + logs.join("\n"));
  assert.equal(run("south"), "extended", "a repeater pointing into the block above powers the piston\n" + logs.join("\n"));
}

// Sneak-use only: the debug stick toggles debug mode (off by default), anything else then moves the
// piston. A plain use is left to the game.
{
  setup();
  const click = (item, sneaking = true) => {
    const event = { player: { isSneaking: sneaking }, block: lib.block(0, 0, 0), itemStack: item && { typeId: item }, isFirstEvent: true, cancel: false };
    mock.interact[0](event); // the first instance, whose onTick is `comp`
    return event.cancel;
  };
  let t = 0;
  const run = () => {
    for (let i = 0; i < 10; i++) {
      mock.tick = t++;
      comp.onTick({ block: lib.block(0, 0, 0) });
    }
    return stateAt(0);
  };
  assert.equal(click(), false, "sneaking does nothing special without debug mode");
  assert.equal(run(), "retracted", "no manual push without debug mode");
  assert.equal(click("debugstick:debug_stick"), true);
  assert.equal(click(undefined, false), false, "a plain use is not captured");
  assert.equal(run(), "retracted", "a plain use does not push");
  assert.equal(click(), true);
  assert.equal(run(), "extended", "manual push in debug mode\n" + logs.join("\n"));
  click("debugstick:debug_stick");
  assert.equal(run(), "retracted", "turning debug mode off drops manual power\n" + logs.join("\n"));
}

assert.deepEqual(logs.filter((l) => l.includes("Error")), [], "no errors were swallowed");

console.warn = origWarn;
console.log("main.js smoke tests passed");
