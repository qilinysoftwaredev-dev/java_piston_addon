import { BlockPermutation, system, world } from "@minecraft/server";
import {
  State,
  START_DELAY_TICKS,
  MOVE_TICKS,
  advance,
  isSettling,
  isTransient,
} from "./machine.js";

// ---------------------------------------------------------------------------
// EXPERIMENTAL BRANCH: tick-driven state machine.
//
// The state machine itself lives in machine.js (pure, tested with node). Here
// it is advanced once per game tick from onTick, with all of its state (state,
// age, pushed, spit) stored in the block entity. There are no timers, no gen
// counter and no recover(): after a reload the piston simply carries on from
// the saved state and age.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PISTON_ID = "custom:piston_block";
const ARM_BLOCK_ID = "custom:piston_arm_block";
const ARM_ENTITY_ID = "custom:piston_arm";

const FACING_STATE = "minecraft:facing_direction";
const EXTENDED_STATE = "custom:extended";
const STICKY_STATE = "custom:sticky";
const FACING_PROPERTY = "custom:facing";

// The piston block has a block entity (minecraft:block_entity with
// dynamic_properties in the block JSON). Its dynamic properties hold the state
// machine, so it survives world reloads and moves with the block.
const DATA_COMPONENT = "minecraft:dynamic_properties";

const PUSH_LIMIT = 12;

// Set to true to log power readings, state changes and checks (with the game
// tick they happened on) to the content log.
const DEBUG = true;

function debug(message) {
  if (DEBUG) console.warn(`[custom piston @${system.currentTick}] ${message}`);
}

// An extension/retraction takes 3 game ticks from signal to completion,
// including a 1 tick start delay (START_DELAY_TICKS). That leaves 2 ticks of
// movement (MOVE_TICKS), during which the arm entity is teleported once per
// tick (no client side animation).

// A stable (EXTENDED / RETRACTED / BLOCKED) piston is compared with the world
// every this many game ticks, outside any timer: a mismatch rebuilds the state
// from the world (resync).
const STABLE_CHECK_TICKS = 20;

// Java parity: a piston that is still sliding home (RETRACTING) counts as a
// moving block and cannot be pushed or pulled by another piston. A piston that
// is only waiting to extend (PENDING_EXTEND) can be pushed, which cancels its
// queued extension.
const STRICT_BUSY_PISTONS = true;

const AIR = "minecraft:air";

const DIRECTIONS = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
};
const DIRECTION_NAMES = Object.keys(DIRECTIONS);

const OPPOSITE = {
  down: "up",
  up: "down",
  north: "south",
  south: "north",
  west: "east",
  east: "west",
};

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
// pushes into them, like air they end a push chain. Extend as needed.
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

// Redstone consumers. Block.getRedstonePower reports the power a consumer
// *receives*, so a powered piston reads above 0 even though it never outputs
// any power. These blocks are skipped when scanning neighbors for power
// sources. Extend as needed.
const NON_SOURCES = new Set([
  PISTON_ID,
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
//                   extended = true, the blocks shift now, the arm entity starts
//                   -> EXTENDING. No power check: the extension was already
//                   decided. A piston pushed away meanwhile loses its record, and
//                   with it the queued extension.
//   BLOCKED         re-plans every tick until the power changes (-> RETRACTED)
//                   or the way is free (push at once).
//   EXTENDING       age 1: signal gone -> PENDING_RETRACT, spit (the head never
//                   lands; blocks that were pushed stay pushed, a sticky piston
//                   that pushed nothing still pulls).
//                   age 2: the head lands. wanted -> EXTENDED, otherwise
//                   PENDING_RETRACT with a pull (a 3 tick / 1.5 redstone tick pulse).
//   EXTENDED        not wanted -> PENDING_RETRACT
//   PENDING_RETRACT 1 tick later: remove the head, extended = false, pull when
//                   sticky and not spit -> RETRACTING
//   RETRACTING      age 2 -> RETRACTED
//
// Pulses of 1 or 2 game ticks spit, 3 or more pull.
// ---------------------------------------------------------------------------

const STATE_VALUES = new Set(Object.values(State));

function isBusy(rec) {
  return isTransient(rec.state);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const scale = (v, n) => ({ x: v.x * n, y: v.y * n, z: v.z * n });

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

function isExtended(block) {
  return Boolean(block.permutation.getState(EXTENDED_STATE));
}

function isSticky(block) {
  return Boolean(block.permutation.getState(STICKY_STATE));
}

function hasHead(block) {
  return block.offset(DIRECTIONS[headOf(block.permutation)])?.typeId === ARM_BLOCK_ID;
}

function keyOf(block) {
  const { x, y, z } = block.location;
  return `${block.dimension.id}|${x},${y},${z}`;
}

function pistonAt(dimension, location) {
  const block = dimension.getBlock(location);
  return block && block.typeId === PISTON_ID ? block : undefined;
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
//   normal:   powered through redstone (front face ignored), polled with
//             getRedstonePower every game tick from onTick, plus on placement.
//             Right after the piston changed its own state (isSettling) that
//             reading is unreliable, so the neighbors are scanned instead.
//   quasi:    power at the block above, sampled from the onTick poll, but only
//             when a neighbor update arrived since the last poll (BUD), and
//             whenever normal power changes. A freshly placed piston starts
//             without it; a piston moved by another piston takes one quasi
//             reading when it arrives (Java checks power on arrival).
//   nbr:      a neighbor update arrived, the next poll takes a quasi reading
//   manual:   toggled by right clicking, handy for testing without redstone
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
    normal: false,
    quasi: false,
    neighborChanged: false,
    manual: false,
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
  const uid = p.get("uid");
  const armId = p.get("armId");
  return {
    available: true,
    data: {
      state,
      age: typeof age === "number" ? age : 0,
      pushed: flag("pushed"),
      spit: flag("spit"),
      normal: flag("normal"),
      quasi: flag("quasi"),
      neighborChanged: flag("nbr"),
      manual: flag("manual"),
      uid: typeof uid === "string" && uid ? uid : newUid(),
      armId: typeof armId === "string" ? armId : "",
    },
  };
}

function readArrived(block) {
  return dataComponent(block)?.get("arrived") === true;
}

function writeData(block, rec) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", rec.state);
  p.set("age", rec.age);
  p.set("pushed", rec.pushed);
  p.set("spit", rec.spit);
  p.set("normal", rec.normal);
  p.set("quasi", rec.quasi);
  p.set("nbr", rec.neighborChanged);
  p.set("manual", rec.manual);
  p.set("uid", rec.uid);
  p.set("armId", rec.armId);
  p.set("arrived", false);
}

/** Resets the saved data. An empty state reads as a fresh block, the empty uid never matches a cached record. */
function clearData(block, arrived = false) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", "");
  p.set("armId", "");
  p.set("uid", "");
  p.set("arrived", arrived);
}

/** Writes the record to the block entity. Best effort: the in memory record stays authoritative. */
function persist(rec) {
  if (rec.cancelled) return;
  try {
    const block = pistonAt(rec.dimension, rec.location);
    if (block) writeData(block, rec);
  } catch (error) {
    debug(`${rec.key} could not save its data: ${error}`);
  }
}

/** A cached record is only valid while the block entity still carries its uid. */
function isCurrent(rec, block) {
  const p = dataComponent(block);
  if (!p) return true; // no block entity: memory only
  return p.get("uid") === rec.uid;
}

/**
 * State from the world alone. A piston that is extended but lost its head
 * block gets the head back (or, when the cell is taken, its extended state is
 * reset).
 */
function initialState(block) {
  if (!isExtended(block)) return State.RETRACTED;
  if (hasHead(block)) return State.EXTENDED;
  const facing = headOf(block.permutation);
  if (tryPlaceHead(block, facing)) {
    debug(`${keyOf(block)} was extended without a head, head placed again`);
    return State.EXTENDED;
  }
  debug(`${keyOf(block)} was extended without a head and the cell is taken, retracting`);
  block.setPermutation(block.permutation.withState(EXTENDED_STATE, false));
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
    debug(`${key} loaded from its block entity: ${rec.state}, age ${rec.age}`);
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
  rec.normal = isNormallyPowered(block, headOf(block.permutation));
  if (arrived) rec.quasi = isQuasiPowered(block);
  debug(
    `${key} new piston record from ${source}: normal ${rec.normal}, ` +
      `${arrived ? `quasi ${rec.quasi} (arrived)` : "quasi not read"}`
  );
  enter(rec, initialState(block));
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
 * A piston pushed or pulled by another piston leaves its data behind: it
 * re-initialises from the world, which also drops an extension it had queued.
 * Bookkeeping only, and it must never throw: call it after the blocks have
 * moved so a failure here cannot leave half a push behind (a piston left at its
 * old position as well as the new one).
 */
function movePiston(source, destination) {
  try {
    cleanupPiston(source);
    cleanupPiston(destination);
    clearData(destination, true);
  } catch (error) {
    console.warn(`[custom piston] could not reset a moved piston's data: ${error}`);
  }
}

function setExtended(block, rec, extended) {
  block.setPermutation(block.permutation.withState(EXTENDED_STATE, extended));
  persist(rec); // a permutation change may reset the block entity, so write the data again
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
 * Power a neighboring block feeds into the blocks around it. Air, blocks that
 * are not part of a circuit (undefined reading) and consumers such as pistons
 * (see NON_SOURCES) feed nothing.
 */
function emittedPower(neighbor) {
  if (!neighbor || neighbor.isAir || NON_SOURCES.has(neighbor.typeId)) return 0;
  return neighbor.getRedstonePower() ?? 0;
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
 * `settling`: the piston changed its own state a moment ago, so its own
 * reading is unreliable (it reads undefined). The neighbors are scanned
 * instead (front face excluded). This can count a dust trail that does not
 * point into the piston, the next reliable reading corrects it.
 */
function isNormallyPowered(block, front, settling = false) {
  if (settling) {
    return DIRECTION_NAMES.some(
      (name) => name !== front && emittedPower(block.offset(DIRECTIONS[name])) > 0
    );
  }
  if ((block.getRedstonePower() ?? 0) <= 0) return false;
  // The front neighbor does not feed the piston, so the power comes from elsewhere.
  if (emittedPower(block.offset(DIRECTIONS[front])) <= 0) return true;
  // The front neighbor feeds the piston: only count it when another face does too.
  return DIRECTION_NAMES.some(
    (name) => name !== front && emittedPower(block.offset(DIRECTIONS[name])) > 0
  );
}

/**
 * Java quasi-connectivity: a piston is also powered if the block above it would
 * be powered. Like Java, only power entering that cell from its other five
 * neighbors counts (not the piston below, and not the block above acting as a
 * source itself, which would otherwise power a piston through its front face).
 * Consumers (powered pistons, ...) next to that cell are not power sources.
 */
function isQuasiPowered(block) {
  const above = block.above();
  if (!above) return false;
  if (above.isAir && (above.getRedstonePower() ?? 0) > 0) return true;
  return DIRECTION_NAMES.some((name) => {
    if (name === "down") return false;
    return emittedPower(above.offset(DIRECTIONS[name])) > 0;
  });
}

function wantsExtended(rec) {
  return rec.manual || rec.normal || rec.quasi;
}

/** Takes a fresh quasi reading. Returns true when it changed. */
function sampleQuasi(block, rec, reason) {
  const quasi = isQuasiPowered(block);
  if (quasi === rec.quasi) return false;
  debug(`${rec.key} quasi ${rec.quasi} -> ${quasi} (${reason})`);
  rec.quasi = quasi;
  persist(rec);
  return true;
}

/**
 * Takes a fresh normal reading (a neighbor scan inside the settle window, see
 * isNormallyPowered). A change also refreshes the quasi reading, unless
 * `refreshQuasi` is false (placement).
 * `reason` is a string or a function returning one (only called on a change).
 * Returns true when it changed.
 */
function sampleNormal(block, rec, reason, refreshQuasi = true) {
  const settling = isSettling(rec.state, rec.age);
  const normal = isNormallyPowered(block, headOf(block.permutation), settling);
  if (normal === rec.normal) return false;
  if (DEBUG) {
    const text = typeof reason === "function" ? reason() : reason;
    debug(`${rec.key} normal ${rec.normal} -> ${normal} (${text}${settling ? ", neighbor scan while settling" : ""})`);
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

/** A piston that is still sliding home is a moving block, like Java's moving_piston. */
function isRetracting(block) {
  const cached = pistons.get(keyOf(block));
  if (cached) return cached.state === State.RETRACTING;
  return readData(block).data?.state === State.RETRACTING;
}

function isPushable(block) {
  if (IMMOVABLE.has(block.typeId) || block.typeId === ARM_BLOCK_ID) return false;
  if (block.typeId === PISTON_ID) {
    if (block.permutation.getState(EXTENDED_STATE)) return false;
    if (STRICT_BUSY_PISTONS && isRetracting(block)) return false;
  }
  if (block.hasComponent("minecraft:inventory")) return false;
  return true;
}

/** Work out which blocks move and whether the push is blocked. */
function planPush(base, facing) {
  const step = DIRECTIONS[facing];
  const chain = [];
  let current = base.offset(step);
  while (current) {
    if (isReplaceable(current)) return { ok: true, chain, end: current };
    if (!isPushable(current) || chain.length >= PUSH_LIMIT) return { ok: false };
    chain.push(current);
    current = current.offset(step);
  }
  return { ok: false }; // ran into the world limit or an unloaded chunk
}

/**
 * Shift the chain one block forward, furthest block first. The cell in front of
 * the piston is left empty, the arm block is placed there once the head has
 * finished moving. The pistons' bookkeeping runs after all blocks have moved.
 */
function shiftChain(plan) {
  const movedPistons = [];
  let destination = plan.end;
  if (!destination.isAir) destroyBlock(destination);
  for (let i = plan.chain.length - 1; i >= 0; i--) {
    const source = plan.chain[i];
    if (source.typeId === PISTON_ID) movedPistons.push([source, destination]);
    destination.setPermutation(source.permutation);
    destination = source;
  }
  destination.setType(AIR);
  for (const [source, target] of movedPistons) movePiston(source, target);
}

/** Sticky retraction: pull the block behind the head into the head's cell. */
function pullBlock(base, facing) {
  const step = DIRECTIONS[facing];
  const front = base.offset(step);
  const source = base.offset(scale(step, 2));
  if (!front || !source || !front.isAir) return;
  if (isReplaceable(source) || !isPushable(source)) return;
  const wasPiston = source.typeId === PISTON_ID;
  front.setPermutation(source.permutation);
  source.setType(AIR);
  if (wasPiston) movePiston(source, front);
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
  const front = base.offset(DIRECTIONS[facing]);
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
  debug(`${rec.key} ${previous} -> ${state}`);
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
      debug(`${rec.key} push blocked, waiting for the power to change or the way to clear`);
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
      return finishRetract(rec);
    default:
      return undefined;
  }
}

/** Commit of an extension: the blocks shift now, the arm entity starts moving. */
function doExtend(rec, piston, facing, plan) {
  rec.pushed = plan.chain.length > 0;
  setExtended(piston, rec, true);
  shiftChain(plan);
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
    debug(`${rec.key} arm entity lost, spawning it again`);
    spawnArm(rec, piston, from, facing);
    persist(rec);
  }
  glideTo(rec, from, to, rec.age / MOVE_TICKS);
}

/** The head lands. It is only visual: a lost arm entity does not matter. */
function placeHead(rec, piston, facing) {
  clearArm(rec);
  if (!tryPlaceHead(piston, facing)) debug(`${rec.key} head cell is taken, no head placed`);
  persist(rec);
  debug(`${rec.key} extend done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}, pushed ${rec.pushed}`);
}

/**
 * Commit of a retraction: remove the head, pull when sticky (unless the
 * extension was cancelled after it pushed something), start the arm entity
 * from the fully extended position.
 */
function doRetract(rec, piston, facing) {
  const step = DIRECTIONS[facing];
  const sticky = isSticky(piston);
  const head = piston.offset(step);
  if (head?.typeId === ARM_BLOCK_ID) head.setType(AIR);
  clearArm(rec); // an unfinished extension animation
  setExtended(piston, rec, false);
  debug(`${rec.key} retract: ${!sticky ? "plain piston" : rec.spit ? "spit, no pull" : "pulling"}`);
  if (sticky && !rec.spit) pullBlock(piston, facing);
  rec.pushed = false;
  rec.spit = false;
  spawnArm(rec, piston, cellOrigin(piston, step), facing);
  persist(rec);
  playPistonSound(piston, false);
}

function finishRetract(rec) {
  clearArm(rec);
  persist(rec);
  debug(`${rec.key} retract done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}`);
}

/**
 * Every STABLE_CHECK_TICKS game ticks: compares a stable state with the world
 * and rebuilds it when they disagree. Replaces the old verify() timers.
 */
function checkStable(rec, block) {
  if (system.currentTick % STABLE_CHECK_TICKS !== 0) return;
  if (rec.state === State.EXTENDED) {
    if (!isExtended(block) || !hasHead(block)) resync(rec, "extended state without extended world");
  } else if (rec.state === State.RETRACTED || rec.state === State.BLOCKED) {
    if (isExtended(block)) resync(rec, "retracted state with an extended block");
  }
}

/** Rebuilds the state from the world: the block's extended state and whether the head block exists. */
function resync(rec, reason) {
  const block = pistonAt(rec.dimension, rec.location);
  if (!block) return dropPiston(rec);
  clearArm(rec);
  rec.pushed = false;
  rec.spit = false;
  const next = initialState(block);
  debug(`${rec.key} resync (${reason}) -> ${next}`);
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
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "tick");
        sampleNormal(
          block,
          rec,
          () =>
            `tick: piston ${block.getRedstonePower()}, ` +
            `front ${emittedPower(block.offset(DIRECTIONS[headOf(block.permutation)]))}, ` +
            `extended ${isExtended(block)}, state ${rec.state} age ${rec.age}`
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
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "placement");
        sampleNormal(block, rec, "placement", false);
      });
    },

    // Quasi powering (BUD): a neighbor update only flags the piston, the next
    // onTick poll takes the quasi reading (a normal power change refreshes it
    // as well).
    onNeighborChanged(event) {
      guard(() => {
        const block = event.block;
        if (block.typeId !== PISTON_ID) return;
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
        if (block.typeId !== PISTON_ID) return;
        debug(
          `${keyOf(block)} redstone update: ${event.previousPowerLevel} -> ${event.powerLevel}, ` +
            `getRedstonePower now ${block.getRedstonePower()}`
        );
        const rec = getPiston(block, "redstone update");
        rec.neighborChanged = true;
        persist(rec);
      });
    },

    onPlayerInteract({ block, player }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "interact");
        if (isBusy(rec)) return;

        if (player?.isSneaking && !isExtended(block)) {
          const nextSticky = !isSticky(block);
          block.setPermutation(block.permutation.withState(STICKY_STATE, nextSticky));
          persist(rec);
          player.onScreenDisplay?.setActionBar(`Piston Mode: ${nextSticky ? "Sticky" : "Normal"}`);
          return;
        }

        // The next onTick acts on it.
        rec.manual = !rec.manual;
        persist(rec);
      });
    },

    // Breaking the piston removes its head as well.
    onPlayerBreak({ block, brokenBlockPermutation }) {
      guard(() => {
        cleanupPiston(block);
        const head = block.offset(DIRECTIONS[headOf(brokenBlockPermutation)]);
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
        if (!base || base.typeId !== PISTON_ID) return;
        cleanupPiston(base);
        destroyBlock(base);
      });
    },
  });
});
