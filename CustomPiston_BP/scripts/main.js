import { BlockPermutation, system, world } from "@minecraft/server";
import {
  State,
  START_DELAY_TICKS,
  MOVE_TICKS,
  SETTLE_TICKS,
  advance,
  isTransient,
} from "./machine.js";
import { DIRECTIONS, DIRECTION_NAMES, OPPOSITE, add, scale } from "./directions.js";
import { outputPower } from "./redstone.js";
import { resolveStructure } from "./structure.js";

// ---------------------------------------------------------------------------
// EXPERIMENTAL BRANCH: tick-driven state machine.
//
// The state machine itself lives in machine.js (pure, tested with node). Here
// it is advanced once per game tick from onTick, with all of its state (state,
// age, pushed, spit) stored in the block entity. There are no timers, no gen
// counter and no recover(): after a reload the piston simply carries on from
// the saved state and age.
//
// Which blocks move is decided by structure.js (a port of Java's
// PistonStructureResolver, so slime and honey blocks work like vanilla), which
// neighbor feeds power into a cell by redstone.js.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PISTON_ID = "custom:piston_block";
const STICKY_PISTON_ID = "custom:sticky_piston_block";
const ARM_BLOCK_ID = "custom:piston_arm_block";
const ARM_ENTITY_ID = "custom:piston_arm";
const DEBUG_STICK_ID = "debugstick:debug_stick"; // from the separate debug stick add-on

const isPistonId = (id) => id === PISTON_ID || id === STICKY_PISTON_ID;

const FACING_STATE = "minecraft:facing_direction";
const STICKY_STATE = "custom:sticky"; // on the arm block only
const FACING_PROPERTY = "custom:facing";

// The piston block's own state, written along the way (see "State machine" below).
const PISTON_STATE = "custom:piston_state";
const PistonBlockState = Object.freeze({
  RETRACTED: "retracted", // head in the base
  MOVING: "moving", // the arm entity is animating, the base has no head
  EXTENDED: "extended", // the arm block stands in front of the base
});
const PISTON_BLOCK_STATES = new Set(Object.values(PistonBlockState));

// The piston block has a block entity (minecraft:block_entity with
// dynamic_properties in the block JSON). Its dynamic properties hold the state
// machine, so it survives world reloads and moves with the block.
const DATA_COMPONENT = "minecraft:dynamic_properties";

// Debug mode is per piston (toggled with the debug stick, off by default). It
// allows manual pushing/pulling and logs that piston's power readings, state
// changes and checks to the content log. DEBUG_ALL logs every piston.
const DEBUG_ALL = false;

function debug(rec, message) {
  if (DEBUG_ALL || rec.debug) console.warn(`[custom piston @${system.currentTick}] ${message}`);
}

// An extension/retraction takes 3 game ticks from signal to completion,
// including a 1 tick start delay (START_DELAY_TICKS). That leaves 2 ticks of
// movement (MOVE_TICKS), during which the arm entity is teleported once per
// tick (no client side animation).

// A stable (EXTENDED / RETRACTED / BLOCKED) piston is compared with the world
// every this many game ticks, outside any timer: a mismatch rebuilds the state
// from the world (resync).
const STABLE_CHECK_TICKS = 20;

const AIR = "minecraft:air";

// Blocks a piston can never push or pull.
const IMMOVABLE = new Set([
  "minecraft:bedrock",
  "minecraft:obsidian",
  "minecraft:crying_obsidian",
  "minecraft:reinforced_deepslate",
  "minecraft:barrier",
  "minecraft:border_block",
  "minecraft:command_block",
  "minecraft:repeating_command_block",
  "minecraft:chain_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
  "minecraft:end_portal",
  "minecraft:end_portal_frame",
  "minecraft:end_gateway",
  "minecraft:portal",
  "minecraft:enchanting_table",
  "minecraft:ender_chest",
  "minecraft:respawn_anchor",
  "minecraft:beacon",
  "minecraft:mob_spawner",
  "minecraft:piston_arm_collision",
  "minecraft:sticky_piston_arm_collision",
]);

// Non-solid blocks that are destroyed (and drop their items) when a piston
// pushes into them, like air they end a push chain. Liquids count as well.
// Extend as needed.
const DESTROYED_WHEN_PUSHED = new Set([
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:snow_layer",
  "minecraft:short_grass",
  "minecraft:tallgrass",
  "minecraft:fern",
  "minecraft:deadbush",
  "minecraft:vine",
  "minecraft:redstone_wire",
  "minecraft:torch",
  "minecraft:redstone_torch",
  "minecraft:soul_torch",
]);

// Blocks that stick to their neighbors, like Java: they drag everything around
// them along, and slime and honey do not stick to each other.
const STICKY_BLOCKS = {
  "minecraft:slime": "slime",
  "minecraft:honey_block": "honey",
};

// Redstone consumers. Block.getRedstonePower reports the power a consumer
// *receives*, so a powered piston reads above 0 even though it never outputs
// any power. These blocks are skipped when scanning neighbors for power
// sources. Extend as needed.
const NON_SOURCES = new Set([
  PISTON_ID,
  STICKY_PISTON_ID,
  ARM_BLOCK_ID,
  "minecraft:piston",
  "minecraft:sticky_piston",
  "minecraft:piston_arm_collision",
  "minecraft:sticky_piston_arm_collision",
  "minecraft:redstone_lamp",
  "minecraft:lit_redstone_lamp",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:tnt",
  "minecraft:noteblock",
]);

// ---------------------------------------------------------------------------
// State machine (see machine.js for the table)
//
//   RETRACTED       idle, head in. wanted -> PENDING_EXTEND
//   PENDING_EXTEND  1 tick later: plan the push; blocked -> BLOCKED, otherwise
//                   the block state becomes moving, the blocks shift now, the arm
//                   entity starts -> EXTENDING. No power check: the extension was
//                   already decided. A piston pushed away meanwhile loses its
//                   record, and with it the queued extension.
//   BLOCKED         re-plans every tick until the power changes (-> RETRACTED)
//                   or the way is free (push at once).
//   EXTENDING       age 1: signal gone -> PENDING_RETRACT, spit (the head never
//                   lands; blocks that were pushed stay pushed, a sticky piston
//                   that pushed nothing still pulls).
//                   age 2: the head lands, the block state becomes extended.
//                   wanted -> EXTENDED, otherwise PENDING_RETRACT with a pull
//                   (a 3 tick / 1.5 redstone tick pulse).
//   EXTENDED        not wanted -> PENDING_RETRACT
//   PENDING_RETRACT 1 tick later: remove the head, the block state becomes
//                   moving, pull when sticky and not spit -> RETRACTING
//   RETRACTING      age 2 -> RETRACTED, the block state becomes retracted
//
// Pulses of 1 or 2 game ticks spit, 3 or more pull.
//
// custom:piston_state in the block JSON: retracted (RETRACTED, PENDING_EXTEND,
// BLOCKED), moving (EXTENDING, RETRACTING and a PENDING_RETRACT after a spit),
// extended (EXTENDED and a PENDING_RETRACT after the head landed). Only a
// retracted piston can be pushed or pulled by another piston.
// ---------------------------------------------------------------------------

const STATE_VALUES = new Set(Object.values(State));

function isBusy(rec) {
  return isTransient(rec.state);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function guard(fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[custom piston] ${error}`);
    return undefined;
  }
}

function isAlive(entity) {
  if (!entity) return false;
  try {
    return typeof entity.isValid === "function" ? entity.isValid() : Boolean(entity.isValid);
  } catch {
    return false;
  }
}

function removeEntity(entity) {
  if (isAlive(entity)) entity.remove();
}

/** The block next to `block` in a direction, undefined outside the world or in an unloaded chunk. */
function neighborOf(block, direction) {
  try {
    return block.offset(DIRECTIONS[direction]);
  } catch {
    return undefined;
  }
}

function blockAt(dimension, location) {
  try {
    return dimension.getBlock(location);
  } catch {
    return undefined;
  }
}

/** Direction the arm block's head points: its facing state is the head direction (defaults to up). */
function facingOf(permutation) {
  const value = permutation.getState(FACING_STATE);
  const name = typeof value === "string" ? value.toLowerCase() : undefined;
  return name && name in DIRECTIONS ? name : "up";
}

/**
 * Direction the piston head points. The piston's facing state records the
 * direction the player was looking when placing it, and like Java the head
 * faces the player, so the head points the opposite way (defaults to up).
 */
function headOf(permutation) {
  const value = permutation.getState(FACING_STATE);
  const name = typeof value === "string" ? value.toLowerCase() : undefined;
  return name && name in OPPOSITE ? OPPOSITE[name] : "up";
}

function pistonBlockState(block) {
  const value = block.permutation.getState(PISTON_STATE);
  return PISTON_BLOCK_STATES.has(value) ? value : PistonBlockState.RETRACTED;
}

function isSticky(block) {
  return block.typeId === STICKY_PISTON_ID;
}

function hasHead(block) {
  return neighborOf(block, headOf(block.permutation))?.typeId === ARM_BLOCK_ID;
}

function keyOf(block) {
  const { x, y, z } = block.location;
  return `${block.dimension.id}|${x},${y},${z}`;
}

function pistonAt(dimension, location) {
  const block = dimension.getBlock(location);
  return block && isPistonId(block.typeId) ? block : undefined;
}

function heldItemId(player) {
  return player.getComponent("minecraft:equippable")?.getEquipment("Mainhand")?.typeId;
}

function destroyBlock(block) {
  const { x, y, z } = block.location;
  block.dimension.runCommand(`setblock ${x} ${y} ${z} air destroy`);
}

function playPistonSound(block, extending) {
  const { x, y, z } = block.location;
  block.dimension.playSound(extending ? "tile.piston.out" : "tile.piston.in", {
    x: x + 0.5,
    y: y + 0.5,
    z: z + 0.5,
  });
}

function newUid() {
  return Math.random().toString(36).slice(2, 10);
}

// ---------------------------------------------------------------------------
// Per piston record
//
// Persisted in the block entity (see readData / writeData):
//   state:    the state machine state
//   age:     game ticks since the state was entered (advanced by onTick while
//             the state is transient)
//   pushed:   the current extension pushed at least one block
//   spit:     the pending retraction must not pull (cancelled mid-move)
//   settle:   ticks left in which the piston's own power reading is unreliable
//             because its block state was just written (see setPistonBlockState)
//   normal:   powered through redstone (front face ignored), polled with
//             getRedstonePower every game tick from onTick, plus on placement.
//             While `settle` runs that reading is unreliable, so the neighbors
//             are scanned instead.
//   quasi:    power at the block above, sampled from the onTick poll, but only
//             when a neighbor update arrived since the last poll (BUD), and
//             whenever normal power changes. A freshly placed piston starts
//             without it; a piston moved by another piston takes one quasi
//             reading when it arrives (Java checks power on arrival).
//   nbr:      a neighbor update arrived, the next poll takes a quasi reading
//   manual:   toggled by right clicking while debug mode is on, handy for
//             testing without redstone
//   debug:    debug mode, toggled with the debug stick. Stays with a piston
//             that another piston moves.
//   uid:      identifies this piston's incarnation, so a cached record is
//             dropped when another piston took its position
//   armId:    id of the arm entity while one exists
//   arrived:  set when another piston moved this one here, cleared when its
//             record is created
//
// Runtime only: entity (cached arm entity) and cancelled.
//
// The records are cached in memory and checked against the block entity's uid
// on every access.
// ---------------------------------------------------------------------------

const pistons = new Map();
let warnedNoBlockEntity = false;

function newRecord(block, key) {
  const { x, y, z } = block.location;
  return {
    key,
    dimension: block.dimension,
    location: { x, y, z },
    state: State.RETRACTED,
    age: 0,
    pushed: false,
    spit: false,
    settle: 0,
    normal: false,
    quasi: false,
    neighborChanged: false,
    manual: false,
    debug: false,
    uid: newUid(),
    armId: "",
    entity: undefined,
    cancelled: false,
  };
}

function dataComponent(block) {
  try {
    return block.getComponent(DATA_COMPONENT);
  } catch {
    return undefined;
  }
}

/** { available: false } without a block entity, { available: true, data } otherwise (data is missing for a fresh block). */
function readData(block) {
  const p = dataComponent(block);
  if (!p) return { available: false };
  const state = p.get("state");
  if (typeof state !== "string" || !STATE_VALUES.has(state)) return { available: true };
  const flag = (key) => p.get(key) === true;
  const age = p.get("age");
  const settle = p.get("settle");
  const uid = p.get("uid");
  const armId = p.get("armId");
  return {
    available: true,
    data: {
      state,
      age: typeof age === "number" ? age : 0,
      pushed: flag("pushed"),
      spit: flag("spit"),
      settle: typeof settle === "number" ? settle : 0,
      normal: flag("normal"),
      quasi: flag("quasi"),
      neighborChanged: flag("nbr"),
      manual: flag("manual"),
      debug: flag("debug"),
      uid: typeof uid === "string" && uid ? uid : newUid(),
      armId: typeof armId === "string" ? armId : "",
    },
  };
}

function readArrived(block) {
  return dataComponent(block)?.get("arrived") === true;
}

function readDebug(block) {
  return dataComponent(block)?.get("debug") === true;
}

function writeData(block, rec) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", rec.state);
  p.set("age", rec.age);
  p.set("pushed", rec.pushed);
  p.set("spit", rec.spit);
  p.set("settle", rec.settle);
  p.set("normal", rec.normal);
  p.set("quasi", rec.quasi);
  p.set("nbr", rec.neighborChanged);
  p.set("manual", rec.manual);
  p.set("debug", rec.debug);
  p.set("uid", rec.uid);
  p.set("armId", rec.armId);
  p.set("arrived", false);
}

/** Resets the saved data. An empty state reads as a fresh block, the empty uid never matches a cached record. */
function clearData(block, arrived = false, debugMode = false) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", "");
  p.set("armId", "");
  p.set("uid", "");
  p.set("arrived", arrived);
  p.set("debug", debugMode);
}

/** Writes the record to the block entity. Best effort: the in memory record stays authoritative. */
function persist(rec) {
  if (rec.cancelled) return;
  try {
    const block = pistonAt(rec.dimension, rec.location);
    if (block) writeData(block, rec);
  } catch (error) {
    debug(rec, `${rec.key} could not save its data: ${error}`);
  }
}

/** A cached record is only valid while the block entity still carries its uid. */
function isCurrent(rec, block) {
  const p = dataComponent(block);
  if (!p) return true; // no block entity: memory only
  return p.get("uid") === rec.uid;
}

/**
 * Writes the piston block's own state. Any write to the piston's block makes its
 * own getRedstonePower unreliable for the next tick (it reads undefined), so the
 * record opens a settle window; onTick scans the neighbors instead meanwhile.
 * A permutation change may also reset the block entity, so the data is written
 * again.
 */
function setPistonBlockState(block, rec, value) {
  if (pistonBlockState(block) === value) return;
  block.setPermutation(block.permutation.withState(PISTON_STATE, value));
  rec.settle = SETTLE_TICKS;
  persist(rec);
}

/**
 * State from the world alone, for a piston without a saved record. A piston that is
 * extended or moving but has no head block gets the head back (or, when the cell is
 * taken, goes back to retracted).
 */
function initialState(block, rec) {
  if (pistonBlockState(block) === PistonBlockState.RETRACTED) return State.RETRACTED;
  if (hasHead(block)) {
    setPistonBlockState(block, rec, PistonBlockState.EXTENDED);
    return State.EXTENDED;
  }
  const facing = headOf(block.permutation);
  if (tryPlaceHead(block, facing)) {
    debug(rec, `${keyOf(block)} was ${pistonBlockState(block)} without a head, head placed again`);
    setPistonBlockState(block, rec, PistonBlockState.EXTENDED);
    return State.EXTENDED;
  }
  debug(rec, `${keyOf(block)} was ${pistonBlockState(block)} without a head and the cell is taken, retracting`);
  setPistonBlockState(block, rec, PistonBlockState.RETRACTED);
  return State.RETRACTED;
}

/**
 * The record of a piston, created on first access. `source` names the entry
 * point that asked, for the debug log. A freshly placed piston starts without
 * quasi power, whichever entry point sees it first; a piston that another
 * piston moved here (`arrived`) takes one quasi reading instead.
 */
function getPiston(block, source = "unknown") {
  const key = keyOf(block);
  const cached = pistons.get(key);
  if (cached) {
    if (isCurrent(cached, block)) return cached;
    dropPiston(cached); // another piston took this position
  }

  const rec = newRecord(block, key);
  pistons.set(key, rec);
  const stored = readData(block);
  if (stored.available && stored.data) {
    // Loaded from the block entity: the state machine just carries on.
    Object.assign(rec, stored.data);
    debug(rec, `${key} loaded from its block entity: ${rec.state}, age ${rec.age}`);
    persist(rec);
    return rec;
  }
  if (!stored.available && !warnedNoBlockEntity) {
    warnedNoBlockEntity = true;
    console.warn(
      "[custom piston] this piston has no block entity, so its state is not saved. Place it again after adding minecraft:block_entity to the block."
    );
  }
  const arrived = stored.available && readArrived(block);
  rec.debug = readDebug(block);
  rec.normal = isNormallyPowered(block, headOf(block.permutation));
  if (arrived) rec.quasi = isQuasiPowered(block);
  debug(
    rec,
    `${key} new piston record from ${source}: normal ${rec.normal}, ` +
      `${arrived ? `quasi ${rec.quasi} (arrived)` : "quasi not read"}`
  );
  enter(rec, initialState(block, rec));
  return rec;
}

function dropPiston(rec) {
  rec.cancelled = true;
  removeEntity(currentArm(rec));
  rec.entity = undefined;
  if (pistons.get(rec.key) === rec) pistons.delete(rec.key);
}

function cleanupPiston(block) {
  const rec = pistons.get(keyOf(block));
  if (rec) dropPiston(rec);
}

/**
 * A piston pushed or pulled by another piston leaves its data behind (except
 * its debug mode): it re-initialises from the world, which also drops an
 * extension it had queued.
 * Bookkeeping only, and it must never throw: call it after the blocks have
 * moved so a failure here cannot leave half a push behind (a piston left at its
 * old position as well as the new one).
 */
function movePiston(source, destination, debugMode) {
  try {
    cleanupPiston(source);
    cleanupPiston(destination);
    clearData(destination, true, debugMode);
  } catch (error) {
    console.warn(`[custom piston] could not reset a moved piston's data: ${error}`);
  }
}

/** The arm entity: the cached reference, or the one named by the saved id. */
function currentArm(rec) {
  if (isAlive(rec.entity)) return rec.entity;
  if (rec.armId && typeof world.getEntity === "function") {
    try {
      const found = world.getEntity(rec.armId);
      if (isAlive(found)) {
        rec.entity = found;
        return found;
      }
    } catch {
      // the entity's chunk is not loaded
    }
  }
  return undefined;
}

function clearArm(rec) {
  removeEntity(currentArm(rec));
  rec.entity = undefined;
  rec.armId = "";
}

// ---------------------------------------------------------------------------
// Power detection (all readings use Block.getRedstonePower)
// ---------------------------------------------------------------------------

/**
 * Power the neighbor of `block` in direction `name` feeds into `block`. redstone.js
 * knows which components only power some sides (repeaters, comparators, observers,
 * torches, dust), air and consumers such as pistons (NON_SOURCES) feed nothing.
 */
function feedPower(block, name) {
  return outputPower(neighborOf(block, name), OPPOSITE[name], NON_SOURCES);
}

/**
 * Normal powering. getRedstonePower only reports the total power the piston
 * receives, so the front face is excluded heuristically: power is ignored when
 * the front neighbor is the only thing that feeds the piston.
 *
 * Plain blocks (the floor, walls, ...) read undefined, which must not count
 * as power: that used to make every piston with a solid neighbor ignore the
 * front face exclusion.
 *
 * `settling`: the piston wrote its own block state a moment ago, so its own
 * reading is unreliable (it reads undefined). The neighbors are scanned
 * instead (front face excluded), counting only those that really output into
 * the piston.
 */
function isNormallyPowered(block, front, settling = false) {
  const fedFrom = (name) => name !== front && feedPower(block, name) > 0;
  if (settling) return DIRECTION_NAMES.some(fedFrom);
  if ((block.getRedstonePower() ?? 0) <= 0) return false;
  // The front neighbor does not feed the piston, so the power comes from elsewhere.
  if (feedPower(block, front) <= 0) return true;
  // The front neighbor feeds the piston: only count it when another face does too.
  return DIRECTION_NAMES.some(fedFrom);
}

/**
 * What powers the block above the piston, for Java quasi-connectivity: a piston is also
 * powered if the block above it would be powered. Like Java, only power entering that
 * cell from its other five neighbors counts (not the piston below, and not the block above
 * acting as a source itself, which would otherwise power a piston through its front face),
 * and only from neighbors that really output toward that cell: a repeater next to it that
 * points elsewhere does not count. Consumers (powered pistons, ...) are not power sources.
 */
function quasiSources(block) {
  const above = neighborOf(block, "up");
  if (!above) return [];
  const found = [];
  if (above.isAir) {
    const power = above.getRedstonePower() ?? 0;
    if (power > 0) found.push({ name: "above", id: above.typeId, power });
  }
  for (const name of DIRECTION_NAMES) {
    if (name === "down") continue;
    const source = neighborOf(above, name);
    const power = outputPower(source, OPPOSITE[name], NON_SOURCES);
    if (power > 0) found.push({ name, id: source.typeId, power });
  }
  return found;
}

function isQuasiPowered(block) {
  return quasiSources(block).length > 0;
}

function wantsExtended(rec) {
  return (rec.debug && rec.manual) || rec.normal || rec.quasi;
}

/** Takes a fresh quasi reading. Returns true when it changed. */
function sampleQuasi(block, rec, reason) {
  const sources = quasiSources(block);
  const quasi = sources.length > 0;
  if (quasi === rec.quasi) return false;
  if (DEBUG_ALL || rec.debug) {
    const from = quasi ? `: ${sources.map((s) => `${s.name} ${s.id} ${s.power}`).join(", ")}` : "";
    debug(rec, `${rec.key} quasi ${rec.quasi} -> ${quasi} (${reason}${from})`);
  }
  rec.quasi = quasi;
  persist(rec);
  return true;
}

/**
 * Takes a fresh normal reading (a neighbor scan while the settle window runs, see
 * isNormallyPowered). A change also refreshes the quasi reading, unless
 * `refreshQuasi` is false (placement).
 * `reason` is a string or a function returning one (only called on a change).
 * Returns true when it changed.
 */
function sampleNormal(block, rec, reason, { refreshQuasi = true, settling = false } = {}) {
  const normal = isNormallyPowered(block, headOf(block.permutation), settling);
  if (normal === rec.normal) return false;
  if (DEBUG_ALL || rec.debug) {
    const text = typeof reason === "function" ? reason() : reason;
    debug(rec, `${rec.key} normal ${rec.normal} -> ${normal} (${text}${settling ? ", neighbor scan while settling" : ""})`);
  }
  rec.normal = normal;
  persist(rec);
  if (refreshQuasi) sampleQuasi(block, rec, "normal power changed");
  return true;
}

/**
 * Quasi power reading from onTick. Only takes a reading when a neighbor update
 * fired since the last poll (onNeighborChanged sets the flag), otherwise it
 * does nothing. The reading looks at the cell above and its neighbors, not at
 * the piston's own circuit component, so it does not need the settle window.
 */
function pollQuasi(rec, block) {
  if (!rec.neighborChanged) return;
  rec.neighborChanged = false;
  persist(rec);
  sampleQuasi(block, rec, "neighbor update");
}

/**
 * True when a neighbor change is this piston's own head appearing or
 * disappearing in its front cell: the change is in the front direction and the
 * new or the previous permutation is the arm block facing the way the piston
 * points. Everything else is a real update, including a block placed, broken,
 * pushed or pulled in the front cell and the arms of other pistons. The engine
 * reports one entry per direction per tick (the permutation before the first
 * change and after the last), so a head change that merges with a real change
 * in the same tick still counts as the head.
 */
function isOwnHeadChange(change, front) {
  if (String(change.direction).toLowerCase() !== front) return false;
  const isOwnArm = (permutation) =>
    permutation?.type?.id === ARM_BLOCK_ID && facingOf(permutation) === front;
  return isOwnArm(change.blockPermutation) || isOwnArm(change.previousPermutation);
}

// ---------------------------------------------------------------------------
// Push / pull logic
// ---------------------------------------------------------------------------

function isReplaceable(block) {
  return block.isAir || block.isLiquid || DESTROYED_WHEN_PUSHED.has(block.typeId);
}

/** Describes a cell for structure.js. Anything outside the world or in an unloaded chunk cannot move. */
function cellInfo(block) {
  if (!block) return { kind: "block" };
  if (block.isAir) return { kind: "air" };
  const id = block.typeId;
  if (block.isLiquid || DESTROYED_WHEN_PUSHED.has(id)) return { kind: "destroy" };
  if (IMMOVABLE.has(id) || id === ARM_BLOCK_ID) return { kind: "block" };
  // Only a retracted piston can move; an extended one, and one that is still moving, is a moving block.
  if (isPistonId(id) && pistonBlockState(block) !== PistonBlockState.RETRACTED) return { kind: "block" };
  if (block.hasComponent("minecraft:inventory")) return { kind: "block" };
  if (id.endsWith("_glazed_terracotta")) return { kind: "normal", pushOnly: true };
  return { kind: "normal", sticky: STICKY_BLOCKS[id] };
}

function resolve(piston, facing, extending) {
  const dimension = piston.dimension;
  const world = { at: (pos) => cellInfo(blockAt(dimension, pos)) };
  return resolveStructure(world, piston.location, facing, extending);
}

/** Work out which blocks move (slime and honey drag their neighbors along) and whether the push is blocked. */
function planPush(piston, facing) {
  return resolve(piston, facing, true);
}

/**
 * Makes a moved observer emit its pulse: placing it by script does not count as
 * being moved by a piston. Experimental, powered_bit may not drive the circuit.
 */
function pulseObserver(dimension, location) {
  const set = (on) =>
    guard(() => {
      const block = blockAt(dimension, location);
      if (block?.typeId !== "minecraft:observer") return;
      block.setPermutation(block.permutation.withState("powered_bit", on));
    });
  system.runTimeout(() => set(true), 2);
  system.runTimeout(() => set(false), 4);
}

/**
 * Move the planned blocks one step. Everything is read first and every source cleared before
 * anything is placed, so the order inside a structure does not matter. Destroyed blocks go
 * first (they drop their items). The pistons' bookkeeping runs after all blocks have moved.
 */
function moveStructure(dimension, plan, vector) {
  for (const pos of plan.destroy) {
    const block = blockAt(dimension, pos);
    if (block && !block.isAir) destroyBlock(block);
  }
  const moved = plan.push.map((pos) => {
    const block = blockAt(dimension, pos);
    const piston = isPistonId(block.typeId);
    return { block, permutation: block.permutation, piston, debugMode: piston && readDebug(block) };
  });
  for (const { block } of moved) block.setType(AIR);
  const movedPistons = [];
  for (const { block, permutation, piston, debugMode } of moved) {
    const destination = blockAt(dimension, add(block.location, vector));
    destination.setPermutation(permutation);
    if (destination.typeId === "minecraft:observer") pulseObserver(dimension, destination.location);
    if (piston) movedPistons.push([block, destination, debugMode]);
  }
  for (const [source, destination, debugMode] of movedPistons) movePiston(source, destination, debugMode);
}

/** Sticky retraction: pull the block behind the head's cell (and whatever sticks to it) one step toward the piston. */
function pullStructure(piston, facing) {
  const plan = resolve(piston, facing, false);
  if (!plan.ok || plan.push.length === 0) return;
  moveStructure(piston.dimension, plan, DIRECTIONS[OPPOSITE[facing]]);
}

function placeArmBlock(front, sticky, facing) {
  let permutation;
  try {
    permutation = BlockPermutation.resolve(ARM_BLOCK_ID, {
      [STICKY_STATE]: sticky,
      [FACING_STATE]: facing,
    });
  } catch {
    // The arm block has no facing state (yet): only the up direction is supported visually.
    permutation = BlockPermutation.resolve(ARM_BLOCK_ID, { [STICKY_STATE]: sticky });
  }
  front.setPermutation(permutation);
}

/** Places the head when its cell is free. Returns whether the head is there afterwards. */
function tryPlaceHead(base, facing) {
  const front = neighborOf(base, facing);
  if (!front) return false;
  if (front.typeId === ARM_BLOCK_ID) return true;
  if (!isReplaceable(front)) return false;
  if (!front.isAir) destroyBlock(front);
  placeArmBlock(front, isSticky(base), facing);
  return true;
}

/** Center of a block's cell at its bottom, which is where the arm entity's origin sits. */
function cellOrigin(block, offset = { x: 0, y: 0, z: 0 }) {
  const { x, y, z } = block.location;
  return { x: x + 0.5 + offset.x, y: y + offset.y, z: z + 0.5 + offset.z };
}

function spawnArmEntity(dimension, location, sticky, facing) {
  const arm = dimension.spawnEntity(ARM_ENTITY_ID, location);
  // Fixed yaw, so the resource pack can rotate the model to world directions.
  arm.setRotation({ x: 0, y: 0 });
  arm.setProperty(FACING_PROPERTY, facing);
  arm.triggerEvent(sticky ? "custom:set_sticky" : "custom:set_normal");
  return arm;
}

function spawnArm(rec, base, location, facing) {
  const arm = spawnArmEntity(base.dimension, location, isSticky(base), facing);
  rec.entity = arm;
  rec.armId = arm.id;
  return arm;
}

/** Moves the arm entity a fraction t (0..1) of the way from one cell to the next. Returns false when it is gone. */
function glideTo(rec, from, to, t) {
  const arm = currentArm(rec);
  if (!arm) return false;
  arm.teleport({
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    z: from.z + (to.z - from.z) * t,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Advancing the state machine
// ---------------------------------------------------------------------------

function enter(rec, state) {
  const previous = rec.state;
  rec.state = state;
  rec.age = 0;
  persist(rec);
  debug(rec, `${rec.key} ${previous} -> ${state}`);
}

/**
 * One tick of the state machine. Called from onTick only, once per game tick,
 * after the power readings. machine.js decides, this applies the action to the
 * world.
 */
function step(rec) {
  const piston = pistonAt(rec.dimension, rec.location);
  if (!piston) return dropPiston(rec);

  const facing = headOf(piston.permutation);
  const planning =
    rec.state === State.BLOCKED ||
    (rec.state === State.PENDING_EXTEND && rec.age >= START_DELAY_TICKS);
  const plan = planning ? planPush(piston, facing) : undefined;

  const next = advance(rec, { wanted: wantsExtended(rec), canPush: Boolean(plan?.ok) });
  rec.spit = next.spit;
  if (next.state !== rec.state) {
    if (next.state === State.BLOCKED) {
      debug(rec, `${rec.key} push blocked, waiting for the power to change or the way to clear`);
    }
    enter(rec, next.state);
  }

  switch (next.action) {
    case "extend":
      return doExtend(rec, piston, facing, plan);
    case "glide":
      return glide(rec, piston, facing);
    case "place_head":
      return placeHead(rec, piston, facing);
    case "retract":
      return doRetract(rec, piston, facing);
    case "finish_retract":
      return finishRetract(rec, piston);
    default:
      return undefined;
  }
}

/** Commit of an extension: the blocks shift now, the arm entity starts moving. */
function doExtend(rec, piston, facing, plan) {
  rec.pushed = plan.push.length > 0;
  setPistonBlockState(piston, rec, PistonBlockState.MOVING);
  moveStructure(piston.dimension, plan, DIRECTIONS[facing]);
  spawnArm(rec, piston, cellOrigin(piston), facing);
  persist(rec);
  playPistonSound(piston, true);
}

/** Intermediate tick of either movement: moves the arm entity (respawning it if it was lost). */
function glide(rec, piston, facing) {
  const step = DIRECTIONS[facing];
  const extending = rec.state === State.EXTENDING;
  const from = extending ? cellOrigin(piston) : cellOrigin(piston, step);
  const to = extending ? cellOrigin(piston, step) : cellOrigin(piston);
  if (!currentArm(rec)) {
    debug(rec, `${rec.key} arm entity lost, spawning it again`);
    spawnArm(rec, piston, from, facing);
    persist(rec);
  }
  glideTo(rec, from, to, rec.age / MOVE_TICKS);
}

/** The head lands. It is only visual: a lost arm entity does not matter. */
function placeHead(rec, piston, facing) {
  clearArm(rec);
  if (!tryPlaceHead(piston, facing)) debug(rec, `${rec.key} head cell is taken, no head placed`);
  setPistonBlockState(piston, rec, PistonBlockState.EXTENDED);
  persist(rec);
  debug(rec, `${rec.key} extend done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}, pushed ${rec.pushed}`);
}

/**
 * Commit of a retraction: remove the head, pull when sticky (unless the
 * extension was cancelled after it pushed something), start the arm entity
 * from the fully extended position.
 */
function doRetract(rec, piston, facing) {
  const step = DIRECTIONS[facing];
  const sticky = isSticky(piston);
  const head = neighborOf(piston, facing);
  if (head?.typeId === ARM_BLOCK_ID) head.setType(AIR);
  clearArm(rec); // an unfinished extension animation
  setPistonBlockState(piston, rec, PistonBlockState.MOVING);
  debug(rec, `${rec.key} retract: ${!sticky ? "plain piston" : rec.spit ? "spit, no pull" : "pulling"}`);
  if (sticky && !rec.spit) pullStructure(piston, facing);
  rec.pushed = false;
  rec.spit = false;
  spawnArm(rec, piston, cellOrigin(piston, step), facing);
  persist(rec);
  playPistonSound(piston, false);
}

function finishRetract(rec, piston) {
  clearArm(rec);
  setPistonBlockState(piston, rec, PistonBlockState.RETRACTED);
  persist(rec);
  debug(rec, `${rec.key} retract done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}`);
}

/**
 * Every STABLE_CHECK_TICKS game ticks: compares a stable state with the world
 * and rebuilds it when they disagree. Replaces the old verify() timers.
 */
function checkStable(rec, block) {
  if (system.currentTick % STABLE_CHECK_TICKS !== 0) return;
  const blockState = pistonBlockState(block);
  if (rec.state === State.EXTENDED) {
    if (blockState !== PistonBlockState.EXTENDED || !hasHead(block)) {
      resync(rec, "extended state without extended world");
    }
  } else if (rec.state === State.RETRACTED || rec.state === State.BLOCKED) {
    if (blockState !== PistonBlockState.RETRACTED) resync(rec, "retracted state with a piston that is not retracted");
  }
}

/** Rebuilds the state from the world: the block's own state and whether the head block exists. */
function resync(rec, reason) {
  const block = pistonAt(rec.dimension, rec.location);
  if (!block) return dropPiston(rec);
  clearArm(rec);
  rec.pushed = false;
  rec.spit = false;
  const next = initialState(block, rec);
  debug(rec, `${rec.key} resync (${reason}) -> ${next}`);
  enter(rec, next);
}

// ---------------------------------------------------------------------------
// Block components
// ---------------------------------------------------------------------------

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent("custom:piston_toggle", {
    // The state machine's clock. Every game tick: normal power (front face
    // ignored), quasi power on ticks after a neighbor update, then one step of
    // the state machine, then the age advances. The block's minecraft:tick
    // component (interval_range [1, 1]) sends this event. A longer interval
    // misses pulses shorter than the interval.
    onTick({ block }) {
      guard(() => {
        if (!isPistonId(block.typeId)) return;
        const rec = getPiston(block, "tick");
        // The piston wrote its own block state last tick: its own reading is unreliable now.
        const settling = rec.settle > 0;
        if (settling) {
          rec.settle -= 1;
          persist(rec);
        }
        sampleNormal(
          block,
          rec,
          () =>
            `tick: piston ${block.getRedstonePower()}, ` +
            `front ${feedPower(block, headOf(block.permutation))}, ` +
            `block state ${pistonBlockState(block)}, state ${rec.state} age ${rec.age}`,
          { settling }
        );
        pollQuasi(rec, block);
        checkStable(rec, block);
        step(rec);
        if (isTransient(rec.state)) {
          rec.age += 1;
          persist(rec);
        }
      });
    },

    // Registers the piston right after placement and takes its normal power
    // reading (a piston placed with normal power extends on the next tick).
    // Quasi power is not checked here: the piston starts without it.
    onPlace({ block }) {
      guard(() => {
        if (!isPistonId(block.typeId)) return;
        const rec = getPiston(block, "placement");
        sampleNormal(block, rec, "placement", { refreshQuasi: false });
      });
    },

    // Quasi powering (BUD): a neighbor update only flags the piston, the next
    // onTick poll takes the quasi reading (a normal power change refreshes it
    // as well).
    onNeighborChanged(event) {
      guard(() => {
        const block = event.block;
        if (!isPistonId(block.typeId)) return;
        const front = headOf(block.permutation);
        const changes = event.getChanges();
        // Ignore updates caused by the piston's own head (see isOwnHeadChange).
        // Every other update counts, including other changes in the front
        // cell. An empty change list is not ignored either.
        if (changes.length > 0 && changes.every((change) => isOwnHeadChange(change, front))) return;
        const rec = getPiston(block, "neighbor update");
        rec.neighborChanged = true;
        persist(rec);
      });
    },

    // The engine reports every change of the piston's own power level here. For the
    // piston that is a block update, as in Java, so it is flagged like a neighbor
    // update: the next onTick poll takes a fresh quasi reading. The reading taken
    // at the moment normal power flips can still be stale (the quasi source reads
    // on for a tick after the piston's own reading dropped to 0), and nothing else
    // would correct it until some other update arrived. Only a change of the
    // piston's own power counts, so a piston that merely sits next to a changing
    // circuit (a displaced piston) is not updated: BUD stays.
    onRedstoneUpdate(event) {
      guard(() => {
        const block = event.block;
        if (!isPistonId(block.typeId)) return;
        const rec = getPiston(block, "redstone update");
        debug(
          rec,
          `${keyOf(block)} redstone update: ${event.previousPowerLevel} -> ${event.powerLevel}, ` +
            `getRedstonePower now ${block.getRedstonePower()}`
        );
        rec.neighborChanged = true;
        persist(rec);
      });
    },

    // With the debug stick: toggles this piston's debug mode. With anything
    // else, and only while debug mode is on: toggles manual power. Sneaking is
    // left alone (the stick uses it for copy/paste).
    onPlayerInteract({ block, player }) {
      guard(() => {
        if (!isPistonId(block.typeId) || !player || player.isSneaking) return;
        const rec = getPiston(block, "interact");

        if (heldItemId(player) === DEBUG_STICK_ID) {
          rec.debug = !rec.debug;
          if (!rec.debug) rec.manual = false;
          persist(rec);
          player.onScreenDisplay?.setActionBar(`Piston debug: ${rec.debug ? "ON" : "OFF"}`);
          return;
        }

        if (!rec.debug || isBusy(rec)) return;
        // The next onTick acts on it.
        rec.manual = !rec.manual;
        persist(rec);
      });
    },

    // Breaking the piston removes its head as well.
    onPlayerBreak({ block, brokenBlockPermutation }) {
      guard(() => {
        cleanupPiston(block);
        const head = neighborOf(block, headOf(brokenBlockPermutation));
        if (head?.typeId === ARM_BLOCK_ID) head.setType(AIR);
      });
    },
  });

  blockComponentRegistry.registerCustomComponent("custom:piston_arm", {
    // Breaking the arm breaks the piston block behind it.
    onPlayerBreak({ block, brokenBlockPermutation }) {
      guard(() => {
        const facing = facingOf(brokenBlockPermutation);
        const base = block.offset(scale(DIRECTIONS[facing], -1));
        if (!base || !isPistonId(base.typeId)) return;
        cleanupPiston(base);
        destroyBlock(base);
      });
    },
  });
});
