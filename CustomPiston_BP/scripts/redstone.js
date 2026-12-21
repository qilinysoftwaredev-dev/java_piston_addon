// Which neighbor actually feeds power into a given cell.
//
// Block.getRedstonePower() only says how much power a block has, not which faces it outputs
// to. Components that do not power in all directions (repeaters, comparators, observers,
// torches, redstone dust) therefore used to count as a source for any cell next to them, which
// is wrong for both normal powering and quasi-connectivity. outputPower() adds the missing
// direction: `toward` is the direction from the source to the cell it would power.
//
// Anything not listed here (levers, buttons, redstone blocks, pressure plates, daylight
// detectors, ...) powers every side, like in Java. Known gaps: a solid block that is itself
// strongly powered is not treated as a source.
//
// It imports nothing from the game, so tests/redstone.test.mjs can run it with plain node.
// The block-state names are the Bedrock ones, they can be checked with the debug log.

import { DIRECTIONS, HORIZONTAL, OPPOSITE } from "./directions.js";

const CARDINAL = "minecraft:cardinal_direction"; // repeater, comparator: from the output side to the input side
const FACING = "minecraft:facing_direction"; // observer: the way its face points, the output is on the back
const TORCH_FACING = "torch_facing_direction"; // top, west, east, north, south or unknown: the side it is attached to

const strip = (id) => (id.startsWith("minecraft:") ? id.slice("minecraft:".length) : id);
const isWire = (id) => id === "redstone_wire";
const isRepeater = (id) => id.endsWith("repeater");
const isComparator = (id) => id.endsWith("comparator");
const isObserver = (id) => id === "observer";
const isTorch = (id) => id.endsWith("redstone_torch");

// Redstone dust connects sideways to these.
const SIGNAL_SOURCE =
  /^(lever|redstone_block|redstone_torch|unlit_redstone_torch|daylight_detector(_inverted)?|target|tripwire_hook|detector_rail|trapped_chest|lightning_rod|(calibrated_)?sculk_sensor|lectern|.*_button|.*_pressure_plate)$/;

// Solid blocks that do not conduct redstone power. Approximation, extend as needed.
const NON_CONDUCTOR =
  /glass|leaves|(^|_)ice$|slime|honey|glowstone|sea_lantern|piston|slab|stairs|fence|_wall$|trapdoor|hopper|chest|cauldron|(^|_)bed$|lantern|sculk_sensor|mob_spawner|scaffolding/;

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

/**
 * Power `source` feeds into the cell on its `toward` side: 0 for air, for blocks in `nonSources`
 * (consumers: block.getRedstonePower reports what they *receive*), for blocks without power and
 * for directional components that point elsewhere.
 */
export function outputPower(source, toward, nonSources) {
  if (!source || source.isAir || nonSources?.has(source.typeId)) return 0;
  const power = source.getRedstonePower() ?? 0;
  if (power <= 0) return 0;
  return outputsToward(source, toward) ? power : 0;
}
