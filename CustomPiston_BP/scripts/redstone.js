// Which neighbor actually feeds power into a given cell.
//
// Block.getRedstonePower() only says how much power a block has, not which faces it outputs
// to. Components that do not power in all directions (repeaters, comparators, observers,
// torches, redstone dust) therefore used to count as a source for any cell next to them, which
// is wrong for both normal powering and quasi-connectivity. outputPower() adds the missing
// direction: `toward` is the direction from the source to the cell it would power.
//
// Conducting blocks (stone, redstone lamps, ...) pass on the strong power they receive, like in
// Java: a button on a lamp powers the pistons next to the lamp. Their own reading is not used
// (a lamp reports what it receives, plain blocks report nothing).
//
// Anything else not listed here (redstone blocks, daylight detectors, ...) powers every side.
// Known gap: tripwire hooks and lightning rods do not strongly power their block.
//
// It imports nothing from the game, so tests/redstone.test.mjs can run it with plain node.
// The block-state names are the Bedrock ones, they can be checked with the debug log.

import { DIRECTIONS, DIRECTION_NAMES, HORIZONTAL, OPPOSITE } from "./directions.js";

const CARDINAL = "minecraft:cardinal_direction"; // repeater, comparator: from the output side to the input side
const FACING = "minecraft:facing_direction"; // observer: the way its face points, the output is on the back
const TORCH_FACING = "torch_facing_direction"; // top, west, east, north, south or unknown: the side it is attached to
// Buttons: the way they point, away from the block they are on.
const BUTTON_FACES = ["down", "up", "north", "south", "west", "east"];

const strip = (id) => (id.startsWith("minecraft:") ? id.slice("minecraft:".length) : id);
const isWire = (id) => id === "redstone_wire";
const isRepeater = (id) => id.endsWith("repeater");
const isComparator = (id) => id.endsWith("comparator");
const isObserver = (id) => id === "observer";
const isTorch = (id) => id.endsWith("redstone_torch");
const isLamp = (id) => id.endsWith("redstone_lamp");

// Redstone dust connects sideways to these.
const SIGNAL_SOURCE =
  /^(lever|redstone_block|redstone_torch|unlit_redstone_torch|daylight_detector(_inverted)?|target|tripwire_hook|detector_rail|trapped_chest|lightning_rod|(calibrated_)?sculk_sensor|lectern|.*_button|.*_pressure_plate)$/;

// Solid blocks that do not conduct redstone power. Approximation, extend as needed.
const NON_CONDUCTOR =
  /^tnt$|glass|leaves|(^|_)ice$|slime|honey|glowstone|sea_lantern|piston|slab|stairs|fence|_wall$|trapdoor|hopper|chest|cauldron|(^|_)bed$|lantern|sculk_sensor|mob_spawner|scaffolding/;

function stateOf(block, name) {
  try {
    const value = block.permutation.getState(name);
    return typeof value === "string" ? value.toLowerCase() : value;
  } catch {
    return undefined;
  }
}

function neighborOf(block, direction) {
  try {
    return block.offset(DIRECTIONS[direction]);
  } catch {
    return undefined;
  }
}

function isSolid(block) {
  try {
    return Boolean(block.isSolid);
  } catch {
    return false;
  }
}

function isConductor(block) {
  return isSolid(block) && !NON_CONDUCTOR.test(strip(block.typeId));
}

// RedStoneWireBlock.shouldConnectTo: does dust connect to `block`, which lies in direction d from it?
function dustConnectsTo(block, d) {
  const id = strip(block.typeId);
  if (isWire(id)) return true;
  if (isRepeater(id)) {
    const facing = stateOf(block, CARDINAL);
    return facing === d || facing === OPPOSITE[d];
  }
  if (isObserver(id)) return stateOf(block, FACING) === d;
  return isComparator(id) || SIGNAL_SOURCE.test(id);
}

// RedStoneWireBlock.getConnectingSide: does the dust connect in direction d (same level, stepping up or down)?
function dustConnects(wire, d) {
  const side = neighborOf(wire, d);
  if (!side) return false;
  const roof = neighborOf(wire, "up");
  const roofOpen = !roof || !isConductor(roof);
  if (roofOpen && !side.isAir && isSolid(side)) {
    const upper = neighborOf(side, "up");
    if (upper && isWire(strip(upper.typeId))) return true; // steps up onto the neighbor
  }
  if (!side.isAir && dustConnectsTo(side, d)) return true;
  if (isConductor(side)) return false;
  const lower = neighborOf(side, "down");
  return Boolean(lower) && isWire(strip(lower.typeId)); // steps down off it
}

// Dust powers the block below it, and the blocks it points at: a connection in that direction, or a
// lone connection on the opposite side (a straight piece extends to both ends). A dot powers nothing sideways.
function dustPoints(wire, d) {
  if (dustConnects(wire, d)) return true;
  const opposite = OPPOSITE[d];
  if (!dustConnects(wire, opposite)) return false;
  return !HORIZONTAL.some((h) => h !== d && h !== opposite && dustConnects(wire, h));
}

/** Does `source` (a block that has power) feed it into the cell on its `toward` side? */
export function outputsToward(source, toward) {
  const id = strip(source.typeId);

  if (isRepeater(id) || isComparator(id)) {
    if (id.startsWith("unpowered_")) return false;
    const output = OPPOSITE[stateOf(source, CARDINAL)];
    return output ? toward === output : true;
  }
  if (isObserver(id)) {
    const output = OPPOSITE[stateOf(source, FACING)];
    return output ? toward === output : true;
  }
  if (isTorch(id)) {
    const attached = stateOf(source, TORCH_FACING);
    if (attached === undefined) return true;
    const side = attached in DIRECTIONS ? attached : "down"; // top and unknown: standing on the block below
    return toward !== side;
  }
  if (isWire(id)) {
    if (toward === "down") return true;
    if (toward === "up") return false;
    return dustPoints(source, toward);
  }
  return true;
}

/** Does `source` strongly power a conducting block on its `toward` side? */
function stronglyPowers(source, toward) {
  const id = strip(source.typeId);
  if (isRepeater(id) || isComparator(id) || isObserver(id) || isWire(id)) return outputsToward(source, toward);
  if (isTorch(id)) return toward === "up";
  if (id.endsWith("_pressure_plate") || id === "detector_rail" || id === "trapped_chest" || id === "lectern") {
    return toward === "down";
  }
  if (id.endsWith("_button")) {
    const value = stateOf(source, "facing_direction") ?? stateOf(source, "minecraft:block_face");
    const face = typeof value === "number" ? BUTTON_FACES[value] : value;
    return face in OPPOSITE ? toward === OPPOSITE[face] : true;
  }
  if (id === "lever") {
    const value = stateOf(source, "lever_direction");
    if (typeof value !== "string") return true;
    if (value.startsWith("up_")) return toward === "down"; // standing on the floor
    if (value.startsWith("down_")) return toward === "up"; // hanging from the ceiling
    return toward === OPPOSITE[value];
  }
  return false;
}

/** The strong power a conducting block receives from its neighbors, which it passes on to every side. */
function strongPowerInto(block) {
  let best = 0;
  for (const name of DIRECTION_NAMES) {
    const source = neighborOf(block, name);
    if (!source || source.isAir) continue;
    const power = source.getRedstonePower() ?? 0;
    if (power > best && stronglyPowers(source, OPPOSITE[name])) best = power;
  }
  return best;
}

function passesPowerOn(block) {
  const id = strip(block.typeId);
  if (SIGNAL_SOURCE.test(id) || isWire(id) || isTorch(id)) return false;
  if (isRepeater(id) || isComparator(id) || isObserver(id)) return false;
  return isLamp(id) || isConductor(block);
}

/**
 * Power `source` feeds into the cell on its `toward` side. A conducting block passes on the
 * strong power it receives. Otherwise 0 for air, for blocks in `nonSources` (consumers:
 * block.getRedstonePower reports what they *receive*), for blocks without power and for
 * directional components that point elsewhere.
 */
export function outputPower(source, toward, nonSources) {
  if (!source || source.isAir) return 0;
  if (passesPowerOn(source)) return strongPowerInto(source);
  if (nonSources?.has(source.typeId)) return 0;
  const power = source.getRedstonePower() ?? 0;
  if (power <= 0) return 0;
  return outputsToward(source, toward) ? power : 0;
}
