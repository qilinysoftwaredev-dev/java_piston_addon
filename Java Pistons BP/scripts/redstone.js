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
// reachSignature() covers Java's longer update range, see there.
//
// Anything else not listed here (redstone blocks, daylight detectors, ...) powers every side.
// It imports nothing from the game, so tests/redstone.test.mjs can run it with plain node.
// The block-state names are the Bedrock ones, they can be checked with the debug log.

import { DIRECTIONS, DIRECTION_NAMES, HORIZONTAL, OPPOSITE, add } from "./directions.js";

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
  /^(lever|redstone_block|redstone_torch|unlit_redstone_torch|daylight_detector(_inverted)?|target|tripwire_hook|detector_rail|trapped_chest|.*lightning_rod|(calibrated_)?sculk_sensor|lectern|jukebox|.*_button|.*_pressure_plate)$/;

// Redstone consumers that report the power they receive: never a source.
const CONSUMER = /(_door|trapdoor|fence_gate|copper_bulb)$|^(golden_rail|activator_rail|bell|hopper)$/;

// Blocks that do not conduct: everything that is not a full cube, and the full blocks Java excludes.
// Block.isSolid is only in the beta scripting API (undefined in the stable one), so every other
// vanilla block counts as a conductor. Approximation, extend as needed.
const NON_CONDUCTOR = new RegExp(
  [
    // full blocks that do not conduct
    "^(tnt|redstone_block|observer|slime|honey_block|glowstone|sea_lantern|beacon|mob_spawner|trial_spawner|vault|(frosted_)?ice)$",
    "glass|leaves|copper_bulb|piston",
    // partial blocks
    "slab$|stairs$|fence|_wall$|_door$|trapdoor|chest|hopper|cauldron|composter|lantern|anvil|chain$|_bars$|_shelf$|_sign$|_banner$|carpet$|rail$",
    "^(bed|bell|brewing_stand|enchanting_table|end_portal_frame|stonecutter_block|grindstone|campfire|soul_campfire|conduit|decorated_pot|flower_pot|cake|scaffolding|farmland|grass_path|dirt_path|snow_layer|powder_snow|web|ladder|end_rod|lectern|dragon_egg|turtle_egg|sniffer_egg|frog_spawn|sea_pickle|frame|glow_frame|moving_block|structure_void|copper_golem_statue|heavy_core)$",
    // redstone components and other attached blocks
    "torch|lever|_button$|_pressure_plate$|repeater|comparator|redstone_wire|trip_?wire|daylight_detector|sculk_sensor|sculk_shrieker|sculk_vein|lightning_rod|_head$|_skull$|^skull$|candle|_amethyst_bud$|^amethyst_cluster$|pointed_dripstone",
    // plants
    "sapling|propagule|vine|lichen|_coral$|coral_fan$|coral_wall_fan$|dripleaf|azalea",
    "^(brown_mushroom|red_mushroom|short_grass|tall_grass|tallgrass|short_dry_grass|tall_dry_grass|seagrass|fern|large_fern|deadbush|bush|firefly_bush|leaf_litter|sweet_berry_bush|kelp|waterlily|bamboo|cactus|cactus_flower|reeds|wheat|carrots|potatoes|beetroot|nether_wart|torchflower_crop|pitcher_crop|melon_stem|pumpkin_stem|cocoa|chorus_plant|chorus_flower|hanging_roots|spore_blossom|pale_hanging_moss|crimson_roots|warped_roots|nether_sprouts|crimson_fungus|warped_fungus|resin_clump)$",
    "^(dandelion|poppy|blue_orchid|allium|azure_bluet|.*_tulip|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|pitcher_plant|sunflower|lilac|rose_bush|peony|.*eyeblossom|wildflowers|pink_petals|yellow_flower|red_flower|double_plant)$",
    "^(fire|soul_fire|portal|end_portal|end_gateway)$",
  ].join("|")
);

// The cells two blocks away from a piston.
const TWO_AWAY = [];
const isAdjacent = (v) => Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z) === 1;
for (let x = -2; x <= 2; x++) {
  for (let y = -2; y <= 2; y++) {
    for (let z = -2; z <= 2; z++) if (Math.abs(x) + Math.abs(y) + Math.abs(z) === 2) TWO_AWAY.push({ x, y, z });
  }
}

function stateOf(block, name) {
  try {
    const value = block.permutation.getState(name);
    return typeof value === "string" ? value.toLowerCase() : value;
  } catch {
    return undefined;
  }
}

function blockOffset(block, offset) {
  try {
    return block.offset(offset);
  } catch {
    return undefined;
  }
}

const neighborOf = (block, direction) => blockOffset(block, DIRECTIONS[direction]);

function isConductor(block) {
  if (block.isAir || block.isLiquid) return false;
  // Other add-ons' blocks are read as power sources instead.
  if (!block.typeId.startsWith("minecraft:")) return false;
  const id = strip(block.typeId);
  return id.endsWith("double_slab") || !NON_CONDUCTOR.test(id);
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
  if (roofOpen && !side.isAir) {
    const upper = neighborOf(side, "up");
    if (upper && isWire(strip(upper.typeId))) return true; // steps up onto the neighbor
  }
  if (!side.isAir && dustConnectsTo(side, d)) return true;
  if (isConductor(side)) return false;
  const lower = neighborOf(side, "down");
  return Boolean(lower) && isWire(strip(lower.typeId)); // steps down off it
}

// Dust powers the block below it, and the blocks it points at: a connection in that direction, or a
// lone connection on the opposite side (a straight piece extends to both ends). Dust with no
// connection at all is a plus that powers all four sides (Java's default; Bedrock has no dot).
function dustPoints(wire, d) {
  const connected = HORIZONTAL.filter((h) => dustConnects(wire, h));
  if (connected.length === 0 || connected.includes(d)) return true;
  return connected.length === 1 && connected[0] === OPPOSITE[d];
}

/** Does `source` (a block that has power) feed it into the cell on its `toward` side? */
export function outputsToward(source, toward) {
  const id = strip(source.typeId);

  if (isRepeater(id) || isComparator(id)) {
    // Bedrock may keep a lit comparator as unpowered_comparator with output_lit_bit set.
    const lit = isComparator(id) && stateOf(source, "output_lit_bit") === true;
    if (id.startsWith("unpowered_") && !lit) return false;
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
  if (
    id.endsWith("_pressure_plate") ||
    id.endsWith("sculk_sensor") ||
    id === "detector_rail" ||
    id === "trapped_chest" ||
    id === "lectern"
  ) {
    return toward === "down";
  }
  // Which side the hook hangs on is not read: any horizontal neighbor.
  if (id === "tripwire_hook") return toward !== "up" && toward !== "down";
  if (id.endsWith("_button") || id.endsWith("lightning_rod")) {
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
function strongPowerInto(block, skip) {
  let best = 0;
  for (const name of DIRECTION_NAMES) {
    const source = neighborOf(block, name);
    if (!source || source.isAir || skip?.(source)) continue;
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
 * strong power it receives. Otherwise 0 for air, for consumers (block.getRedstonePower reports
 * what they *receive*; `nonSources` adds more), for blocks without power and for directional
 * components that point elsewhere. Blocks for which `skip` is true (still being moved by a
 * piston) feed nothing.
 */
export function outputPower(source, toward, nonSources, skip) {
  if (!source || source.isAir || skip?.(source)) return 0;
  if (CONSUMER.test(strip(source.typeId))) return 0;
  if (passesPowerOn(source)) return strongPowerInto(source, skip);
  if (nonSources?.has(source.typeId)) return 0;
  const power = source.getRedstonePower() ?? 0;
  if (power <= 0) return 0;
  return outputsToward(source, toward) ? power : 0;
}

/**
 * Java: components also update blocks that are not next to them. Dust and torches update
 * everything within two blocks; levers, buttons, plates, repeaters, comparators and observers
 * update around the block they strongly power. Bedrock only tells a piston about its six direct
 * neighbors, so main.js watches this signature of the powered components two blocks away that
 * would have updated the piston in Java (e.g. a lever on top of the block above it).
 */
export function reachSignature(piston, skip) {
  let signature = "";
  TWO_AWAY.forEach((offset, index) => {
    const source = blockOffset(piston, offset);
    if (!source || source.isAir || skip?.(source)) return;
    const id = strip(source.typeId);
    const reaches =
      isWire(id) ||
      isTorch(id) ||
      DIRECTION_NAMES.some((d) => isAdjacent(add(offset, DIRECTIONS[d])) && stronglyPowers(source, d));
    if (!reaches) return;
    const power = source.getRedstonePower() ?? 0;
    if (power > 0) signature += `${index}:${power};`;
  });
  return signature;
}
