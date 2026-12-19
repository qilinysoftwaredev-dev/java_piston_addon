// Run with:  node tests/machine.test.mjs
// Drives advance() with a tiny 1-D world (piston at x=0 facing +x) and checks the results the
// simulations in piston_sim.py / jeb_sim.py gave for the same table.
import assert from "node:assert/strict";
import { advance, isTransient, isSettling, State } from "../CustomPiston_BP/scripts/machine.js";

function makeWorld({ sticky = true, cells = { 1: "B" } } = {}) {
  const w = { cells: { ...cells }, sticky, rec: { state: State.RETRACTED, age: 0, pushed: false, spit: false }, log: [], t: 0 };

  // Same rule as planPush: the contiguous run of blocks from x=1 must end in an empty cell.
  w.plan = () => {
    let x = 1;
    const chain = [];
    while (w.cells[x]) {
      if (w.cells[x] !== "B") return { ok: false, chain };
      chain.push(x++);
    }
    return { ok: true, chain };
  };

  w.act = (action) => {
    const { cells, rec } = w;
    if (action === "extend") {
      const { chain } = w.plan();
      rec.pushed = chain.length > 0;
      for (const x of [...chain].reverse()) cells[x + 1] = cells[x], delete cells[x];
      w.log.push([w.t, "extend"]);
    } else if (action === "place_head") {
      cells[1] = "H";
      w.log.push([w.t, "head"]);
    } else if (action === "retract") {
      if (cells[1] === "H") delete cells[1];
      if (w.sticky && !rec.spit && cells[2] === "B") (cells[1] = cells[2]), delete cells[2];
      w.log.push([w.t, rec.spit || !w.sticky ? "retract (no pull)" : "retract (pull)"]);
    }
  };

  w.tick = (wanted) => {
    const { rec } = w;
    const needsPlan = rec.state === State.BLOCKED || (rec.state === State.PENDING_EXTEND && rec.age >= 1);
    const canPush = needsPlan ? w.plan().ok : false;
    const r = advance(rec, { wanted, canPush });
    if (r.state !== rec.state) {
      rec.state = r.state;
      rec.age = 0;
    }
    rec.spit = r.spit;
    w.act(r.action);
    if (isTransient(rec.state)) rec.age += 1; // end of tick, as endTick() does in main.js
    w.t += 1;
  };

  w.run = (power, ticks) => {
    for (let t = 0; t < ticks; t++) w.tick(power(t));
    return w;
  };
  return w;
}

const block = (w) => Object.keys(w.cells).filter((x) => w.cells[x] === "B").map(Number);

// 1. Pulse length: 1-2 game ticks spit (block stays pushed), 3+ pull it back.
for (let n = 1; n <= 8; n++) {
  const w = makeWorld().run((t) => t < n, 40);
  assert.deepEqual(block(w), [n <= 2 ? 2 : 1], `sticky, ${n}-tick pulse`);
  assert.equal(w.rec.state, State.RETRACTED);
}

// 2. A plain piston never pulls.
for (const n of [1, 3, 6]) {
  const w = makeWorld({ sticky: false }).run((t) => t < n, 40);
  assert.deepEqual(block(w), [2], `plain, ${n}-tick pulse`);
}

// 3. Pull on cancel: nothing to push, a block sits behind the empty cell -> pulled even on a 2-tick pulse.
{
  const w = makeWorld({ cells: { 2: "B" } }).run((t) => t < 2, 40);
  assert.deepEqual(block(w), [1], "pushed nothing, still pulls");
}

// 4. Timing of a held (long) pulse: commit on tick 1, head on tick 3, retract commit one tick after power drops.
{
  const w = makeWorld().run((t) => t < 10, 30);
  assert.deepEqual(w.log, [[1, "extend"], [3, "head"], [11, "retract (pull)"]]);
}

// 5. 1.5-tick pulse (3 game ticks): head lands, then retracts with a pull.
{
  const w = makeWorld().run((t) => t < 3, 30);
  assert.deepEqual(w.log, [[1, "extend"], [3, "head"], [4, "retract (pull)"]]);
}

// 6. Blocked until the way is clear, then extends.
{
  const w = makeWorld({ cells: { 1: "B", 2: "W" } });
  w.run(() => true, 6);
  assert.equal(w.rec.state, State.BLOCKED);
  delete w.cells[2];
  w.run(() => true, 6);
  assert.equal(w.rec.state, State.EXTENDED);
  assert.deepEqual(block(w), [2]);
}

// 7. Power drops for 1 tick while extended: retracts, then extends again, ends extended with the block pushed.
{
  const w = makeWorld().run((t) => t < 10 || t >= 11, 60);
  assert.equal(w.rec.state, State.EXTENDED);
  assert.deepEqual(block(w), [2]);
}

// 8. The settle window covers the two ticks after a commit when the piston's own reading is unreliable.
assert.equal(isSettling(State.EXTENDING, 0), true);
assert.equal(isSettling(State.EXTENDING, 1), true);
assert.equal(isSettling(State.EXTENDING, 2), false);
assert.equal(isSettling(State.EXTENDED, 1), false);

console.log("machine tests passed");
