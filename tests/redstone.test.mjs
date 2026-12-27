// Run with:  node tests/redstone.test.mjs
// Checks outputPower: which neighbor feeds power into which cell. `toward` is the direction from the
// source to the cell it would power. Cells are {id, states, power} on a tiny map,
// without Block.isSolid: the stable scripting API does not have it.
import assert from "node:assert/strict";
import { outputPower, outputsToward, reachSignature } from "../Java Pistons BP/scripts/redstone.js";

function worldOf(cells) {
  const at = (x, y, z) => {
    const cell = cells[`${x},${y},${z}`] ?? { id: "air" };
    const states = cell.states ?? {};
    return {
      typeId: `minecraft:${cell.id}`,
      isAir: cell.id === "air",
      permutation: { getState: (name) => states[name] },
      getRedstonePower: () => cell.power,
      offset: (v) => at(x + v.x, y + v.y, z + v.z),
    };
  };
  return at;
}

const DIRS = ["down", "up", "north", "south", "west", "east"];
const powered = (source, toward) => outputPower(source, toward, new Set()) > 0;
const targets = (source) => DIRS.filter((d) => powered(source, d));
const CROSS = ["down", "north", "south", "west", "east"];

// Levers, buttons, redstone blocks: every side.
{
  const at = worldOf({ "0,0,0": { id: "lever", power: 15 } });
  assert.deepEqual(targets(at(0, 0, 0)), DIRS);
}

// No power, no output. Air and consumers feed nothing.
{
  const at = worldOf({ "0,0,0": { id: "lever", power: 0 }, "1,0,0": { id: "lever", power: undefined }, "2,0,0": { id: "java_pistons:thing", power: 15 } });
  assert.deepEqual(targets(at(0, 0, 0)), []);
  assert.deepEqual(targets(at(1, 0, 0)), []);
  assert.equal(outputPower(at(2, 0, 0), "west", new Set(["minecraft:java_pistons:thing"])), 0);
  assert.equal(outputPower(at(5, 5, 5), "west", new Set()), 0);
}

// Consumers that report the power they receive are never sources.
for (const id of ["wooden_door", "iron_door", "trapdoor", "spruce_fence_gate", "golden_rail", "activator_rail", "hopper"]) {
  const at = worldOf({ "0,0,0": { id, power: 15 } });
  assert.deepEqual(targets(at(0, 0, 0)), [], id);
}

// A block that is still being moved feeds nothing.
{
  const at = worldOf({ "0,0,0": { id: "redstone_block", power: 15 } });
  assert.equal(outputPower(at(0, 0, 0), "west", new Set(), () => true), 0);
}

// Repeater: only the output side. cardinal_direction points from the output side to the input side,
// so a repeater with cardinal_direction=east outputs to the west.
{
  const at = worldOf({
    "0,0,0": { id: "powered_repeater", power: 15, states: { "minecraft:cardinal_direction": "east" } },
    "1,0,0": { id: "unpowered_repeater", power: 15, states: { "minecraft:cardinal_direction": "east" } },
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["west"]);
  assert.deepEqual(targets(at(1, 0, 0)), [], "an unpowered repeater outputs nothing");
}

// Comparator: same rule, also when a lit one is stored as unpowered_comparator.
{
  const north = { "minecraft:cardinal_direction": "north" };
  const at = worldOf({
    "0,0,0": { id: "powered_comparator", power: 7, states: north },
    "1,0,0": { id: "unpowered_comparator", power: 7, states: { ...north, output_lit_bit: true } },
    "2,0,0": { id: "unpowered_comparator", power: 7, states: { ...north, output_lit_bit: false } },
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["south"]);
  assert.deepEqual(targets(at(1, 0, 0)), ["south"]);
  assert.deepEqual(targets(at(2, 0, 0)), []);
}

// Observer: the output is on the back, opposite to the way its face points.
{
  const at = worldOf({ "0,0,0": { id: "observer", power: 15, states: { "minecraft:facing_direction": "up" } } });
  assert.deepEqual(targets(at(0, 0, 0)), ["down"]);
}

// A directional component whose state cannot be read stays permissive (the old behavior).
{
  const at = worldOf({ "0,0,0": { id: "powered_repeater", power: 15 } });
  assert.deepEqual(targets(at(0, 0, 0)), DIRS);
}

// Torch: everything except the block it is attached to.
{
  const at = worldOf({
    "0,0,0": { id: "redstone_torch", power: 15, states: { torch_facing_direction: "top" } },
    "1,0,0": { id: "redstone_torch", power: 15, states: { torch_facing_direction: "west" } },
    "2,0,0": { id: "redstone_torch", power: 15, states: { torch_facing_direction: "unknown" } },
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["up", "north", "south", "west", "east"]);
  assert.deepEqual(targets(at(1, 0, 0)), ["down", "up", "north", "south", "east"]);
  assert.deepEqual(targets(at(2, 0, 0)), ["up", "north", "south", "west", "east"]);
}

// Dust: a lone piece is a plus that powers all four sides and the block below.
{
  const at = worldOf({ "0,0,0": { id: "redstone_wire", power: 15 } });
  assert.deepEqual(targets(at(0, 0, 0)), CROSS);
}

// Dust connected on one side extends to the other: it points at both ends of the line, nowhere else.
{
  const at = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "1,0,0": { id: "redstone_wire", power: 14 },
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["down", "west", "east"]);
}

// A corner: dust connected north and east points at north and east only (a bend does not extend).
{
  const at = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "0,0,-1": { id: "redstone_wire", power: 14 },
    "1,0,0": { id: "redstone_wire", power: 14 },
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["down", "north", "east"]);
}

// Dust pointing at a lever or a comparator connects to it, and so extends to the other side.
{
  const sideways = { id: "powered_repeater", power: 15, states: { "minecraft:cardinal_direction": "east" } };
  const at = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "1,0,0": { id: "lever", power: 15 },
    "10,0,0": { id: "redstone_wire", power: 15 },
    "11,0,0": sideways,
    "20,0,0": { id: "redstone_wire", power: 15 },
    "21,0,0": { id: "lever", power: 15 },
    "20,0,1": sideways,
  });
  assert.deepEqual(targets(at(0, 0, 0)), ["down", "west", "east"]);
  // A repeater in line with the dust connects; one turned sideways to it does not.
  assert.deepEqual(targets(at(10, 0, 0)), ["down", "west", "east"]);
  assert.deepEqual(targets(at(20, 0, 0)), ["down", "west", "east"]);
}

// Dust steps up onto a solid block when a piece of dust sits on top, and down off the edge of one.
{
  const up = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "1,0,0": { id: "stone" },
    "1,1,0": { id: "redstone_wire", power: 14 },
  });
  assert.deepEqual(targets(up(0, 0, 0)), ["down", "west", "east"]);
  const roofed = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "0,1,0": { id: "stone" },
    "0,0,-1": { id: "redstone_wire", power: 14 },
    "1,0,0": { id: "stone" },
    "1,1,0": { id: "redstone_wire", power: 14 },
  });
  assert.deepEqual(targets(roofed(0, 0, 0)), ["down", "north", "south"], "a solid block above the dust stops the step up");
  const step = worldOf({
    "0,0,0": { id: "redstone_wire", power: 15 },
    "1,0,0": { id: "air" },
    "1,-1,0": { id: "redstone_wire", power: 14 },
  });
  assert.deepEqual(targets(step(0, 0, 0)), ["down", "west", "east"]);
}

// A strongly powered solid block passes the power on; double slabs and packed ice are solid too.
{
  for (const [id, conducts] of [["stone", true], ["oak_double_slab", true], ["packed_ice", true], ["oak_slab", false], ["ice", false], ["copper_bulb", false], ["glass", false], ["grass_block", true], ["mangrove_planks", true], ["chiseled_bookshelf", true], ["tube_coral_block", true], ["oak_stairs", false]]) {
    const at = worldOf({
      "0,0,0": { id },
      "0,1,0": { id: "lever", power: 15, states: { lever_direction: "up_east_west" } },
    });
    assert.equal(powered(at(0, 0, 0), "east"), conducts, id);
  }
}

// Java's longer update range: what two blocks away from a piston (at 0,0,0) would update it.
{
  const reach = (cells) => reachSignature(worldOf(cells)(0, 0, 0)) !== "";
  const lever = { id: "lever", power: 15, states: { lever_direction: "up_east_west" } };
  assert.equal(reach({ "0,2,0": lever }), true, "lever on top of the block above");
  assert.equal(reach({ "0,2,0": { ...lever, power: 0 } }), false, "an unpowered one");
  assert.equal(reach({ "0,2,0": { id: "redstone_block", power: 15 } }), false, "a redstone block only updates neighbors");
  assert.equal(reach({ "1,1,0": { id: "redstone_wire", power: 3 } }), true, "dust");
  const repeater = (cardinal) => ({ id: "powered_repeater", power: 15, states: { "minecraft:cardinal_direction": cardinal } });
  assert.equal(reach({ "1,1,0": repeater("east") }), true, "repeater into the block above");
  assert.equal(reach({ "1,1,0": repeater("west") }), false, "repeater pointing away");
}

// outputsToward on its own does not look at power.
{
  const at = worldOf({ "0,0,0": { id: "observer", power: 0, states: { "minecraft:facing_direction": "north" } } });
  assert.equal(outputsToward(at(0, 0, 0), "south"), true);
  assert.equal(outputsToward(at(0, 0, 0), "north"), false);
}

console.log("redstone tests passed");
