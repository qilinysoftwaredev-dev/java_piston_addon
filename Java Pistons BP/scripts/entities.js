// Entities and moving pistons, following Java's PistonMovingBlockEntity: whatever is in the way of
// a moving block or head is pushed out of it, slime launches what it pushes, and honey carries what
// stands on it sideways. Unlike Java, honey also takes along whatever is clipped inside it, both
// pushing and pulling. It imports nothing from the game, so tests/entities.test.mjs can run it
// with plain node.
//
// Java moves a block over 2 ticks and the entities in its way up to 0.5 blocks per tick. Here a
// pushed block is placed at its destination at once, so entities are moved the whole way on that
// tick. Entities launched by slime are not teleported: their velocity alone carries them out. The
// head only lands after 2 ticks, so it pushes in two half steps, like Java.

import { DIRECTIONS, add, axisOf } from "./directions.js";

export const SKIN = 0.01; // the gap Java leaves after pushing an entity
export const HEAD_STEP_MAX = 0.5 + SKIN;
export const BLOCK_PUSH_MAX = 1 + SKIN;
export const LAUNCH_SPEED = 1; // blocks per tick (20 per second)

const EPS = 0.001; // entity positions are 32 bit floats
const AXES = ["x", "y", "z"];
const SLIME = "minecraft:slime";
const HONEY = "minecraft:honey_block";

// Never moved: what Java ignores, and the add-on's own arm entity.
const IGNORED = new Set([
  "java_pistons:piston_arm",
  "minecraft:painting",
  "minecraft:ender_dragon",
  "minecraft:area_effect_cloud",
  "minecraft:lightning_bolt",
]);

export function overlaps(a, b) {
  return AXES.every((k) => a.min[k] < b.max[k] - EPS && a.max[k] > b.min[k] + EPS);
}

/** How far `box` has to move in `direction` to get out of `region` (0 when they do not overlap). */
export function pushDistance(region, box, direction) {
  if (!overlaps(region, box)) return 0;
  const axis = axisOf(direction);
  const depth =
    DIRECTIONS[direction][axis] > 0 ? region.max[axis] - box.min[axis] : box.max[axis] - region.min[axis];
  return depth + SKIN;
}

function shifted(box, axis, by) {
  return {
    min: { ...box.min, [axis]: box.min[axis] + by },
    max: { ...box.max, [axis]: box.max[axis] + by },
  };
}

/** Shortens a move so `box` stops at the first block it cannot pass into. */
export function clampDistance(box, direction, distance, isPassable) {
  const axis = axisOf(direction);
  const sign = DIRECTIONS[direction][axis];
  const [u, w] = AXES.filter((k) => k !== axis);
  const lead = sign > 0 ? box.max[axis] : box.min[axis];
  let face = sign > 0 ? Math.ceil(lead - EPS) : Math.floor(lead + EPS);
  for (; (face - lead) * sign < distance; face += sign) {
    const layer = sign > 0 ? face : face - 1;
    for (let i = Math.floor(box.min[u] + EPS); i <= Math.floor(box.max[u] - EPS); i++) {
      for (let j = Math.floor(box.min[w] + EPS); j <= Math.floor(box.max[w] - EPS); j++) {
        if (!isPassable({ [axis]: layer, [u]: i, [w]: j })) return Math.max(0, (face - lead) * sign);
      }
    }
  }
  return distance;
}

/** The space a moved block fills, undefined for blocks without collision. */
export function blockBox(pos, id, permutation) {
  if (id.endsWith("rail")) return undefined;
  let low = 0;
  let high = 1;
  if (id === HONEY) high = 15 / 16;
  else if (id.endsWith("carpet")) high = 1 / 16;
  else if (id.endsWith("_slab") && !id.includes("double")) {
    if (permutation?.getState("minecraft:vertical_half") === "top") low = 0.5;
    else high = 0.5;
  }
  return {
    min: { x: pos.x, y: pos.y + low, z: pos.z },
    max: { x: pos.x + 1, y: pos.y + high, z: pos.z + 1 },
  };
}

/** The part of the front cell the head fills at `progress` (0..1). */
export function headRegion(pistonPos, direction, progress) {
  const cell = add(pistonPos, DIRECTIONS[direction]);
  const region = { min: { ...cell }, max: add(cell, { x: 1, y: 1, z: 1 }) };
  const axis = axisOf(direction);
  if (DIRECTIONS[direction][axis] > 0) region.max[axis] = region.min[axis] + progress;
  else region.min[axis] = region.max[axis] - progress;
  return region;
}

function standsOn(box, pos) {
  return (
    box.min.y >= pos.y + 0.8 && box.min.y <= pos.y + 1.1 &&
    box.min.x < pos.x + 1 && box.max.x > pos.x &&
    box.min.z < pos.z + 1 && box.max.z > pos.z
  );
}

/**
 * What a set of moving blocks does to one entity.
 * moves: [{ from, to, id, permutation }]
 * `carried` means honey takes the entity along with the structure.
 */
export function blockEffect(box, moves, direction, extending) {
  const axis = axisOf(direction);
  const sign = DIRECTIONS[direction][axis];
  const shapes = moves
    .map((move) => ({ id: move.id, shape: blockBox(move.to, move.id, move.permutation) }))
    .filter((move) => move.shape)
    .sort((a, b) => (a.shape.min[axis] - b.shape.min[axis]) * sign);
  let current = box;
  let distance = 0;
  let launch = false;
  for (const { id, shape } of shapes) {
    if (extending && id === SLIME && overlaps(shape, box)) launch = true;
    const by = pushDistance(shape, current, direction);
    current = shifted(current, axis, sign * by);
    distance += by;
  }
  // Clipped inside honey (any direction), or standing on it (sideways only).
  const carried = moves.some(
    (move) =>
      move.id === HONEY &&
      (overlaps(blockBox(move.from, HONEY), box) || (axis !== "y" && standsOn(box, move.from)))
  );
  if (carried) distance = Math.max(distance, 1);
  return { distance: Math.min(distance, BLOCK_PUSH_MAX), launch, carried };
}

function isPushable(entity) {
  const id = entity.typeId;
  if (IGNORED.has(id) || id.startsWith("debugstick:")) return false;
  if (id === "minecraft:player" && String(entity.getGameMode()).toLowerCase() === "spectator") return false;
  // A rider moves with its vehicle; teleporting it would dismount it.
  return !entity.getComponent("minecraft:riding");
}

function forEachEntity(dimension, cells, apply) {
  if (cells.length === 0) return;
  const center = { x: 0, y: 0, z: 0 };
  for (const cell of cells) for (const k of AXES) center[k] += (cell[k] + 0.5) / cells.length;
  const reach = Math.max(
    ...cells.map((c) => Math.hypot(c.x + 0.5 - center.x, c.y + 0.5 - center.y, c.z + 0.5 - center.z))
  );
  // The margin covers large entities, whose position is far from their edges.
  for (const entity of dimension.getEntities?.({ location: center, maxDistance: reach + 8 }) ?? []) {
    try {
      if (!isPushable(entity)) continue;
      const { center: c, extent: e } = entity.getAABB();
      apply(entity, {
        min: { x: c.x - e.x, y: c.y - e.y, z: c.z - e.z },
        max: { x: c.x + e.x, y: c.y + e.y, z: c.z + e.z },
      });
    } catch (error) {
      console.warn(`[custom piston] could not push an entity: ${error}`);
    }
  }
}

function moveEntity(entity, box, direction, distance, isPassable) {
  if (distance <= 0) return;
  const by = clampDistance(box, direction, distance, isPassable);
  if (by <= 0) return;
  const v = DIRECTIONS[direction];
  const { x, y, z } = entity.location;
  // The game throws when a player is teleported with keepVelocity.
  const options = entity.typeId === "minecraft:player" ? {} : { keepVelocity: true };
  entity.teleport({ x: x + v.x * by, y: y + v.y * by, z: z + v.z * by }, options);
}

// Players are launched on the next tick: index.js supplies the scheduler. Without one (tests) the
// launch runs at once.
let schedule = (launch) => launch();

export function setLaunchScheduler(scheduler) {
  schedule = scheduler;
}

function launchEntity(entity, direction) {
  const v = DIRECTIONS[direction];
  if (entity.typeId === "minecraft:player") {
    schedule(() => {
      try {
        entity.applyKnockback({ x: v.x * LAUNCH_SPEED, z: v.z * LAUNCH_SPEED }, v.y * LAUNCH_SPEED);
      } catch (error) {
        console.warn(`[custom piston] could not launch a player: ${error}`);
      }
    });
    return;
  }
  const axis = axisOf(direction);
  const impulse = { x: 0, y: 0, z: 0 };
  impulse[axis] = v[axis] * LAUNCH_SPEED - entity.getVelocity()[axis];
  entity.applyImpulse(impulse);
}

const cellKey = ({ x, y, z }) => `${x},${y},${z}`;

/** Call after the blocks have been placed at their destinations. */
export function pushWithBlocks(dimension, moves, direction, { extending, isPassable }) {
  const cells = moves.flatMap((move) => [move.from, move.to]);
  // A carried entity moves together with the structure, so the moved blocks do not stop it.
  const destinations = new Set(moves.map((move) => cellKey(move.to)));
  const alongside = (pos) => destinations.has(cellKey(pos)) || isPassable(pos);
  forEachEntity(dimension, cells, (entity, box) => {
    const { distance, launch, carried } = blockEffect(box, moves, direction, extending);
    // A launched entity is not teleported, its velocity moves it.
    if (launch) launchEntity(entity, direction);
    else moveEntity(entity, box, direction, distance, carried ? alongside : isPassable);
  });
}

/** One step of the extending head: progress 0.5, then 1. */
export function pushWithHead(dimension, pistonPos, direction, progress, isPassable) {
  const region = headRegion(pistonPos, direction, progress);
  forEachEntity(dimension, [add(pistonPos, DIRECTIONS[direction])], (entity, box) => {
    const distance = Math.min(pushDistance(region, box, direction), HEAD_STEP_MAX);
    moveEntity(entity, box, direction, distance, isPassable);
  });
}
