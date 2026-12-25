// Entity pushing, after Java's PistonMovingBlockEntity.
//
// - An entity in the volume a moving block (or the head) sweeps is moved in the
//   movement direction until it is clear of the block's final position.
// - A moving slime block also launches it along that direction.
// - A honey block moving sideways carries the entities standing on it.
//
// Java spreads the movement over 2 ticks. Here the blocks are in their final
// place at once, so the entities are moved at once too.
//
// Uses no module imports, so it can be tested with node.

const AXES = ["x", "y", "z"];
const EXTRA = 0.01; // Java moves slightly further than the overlap
const TOUCH = 0.001; // boxes that only touch do not intersect
const SEARCH_RADIUS = 8; // beyond the moving cells, enough for large mobs
const SLIME = "minecraft:slime";
const HONEY = "minecraft:honey_block";

// Entities pistons do not move (Java's PushReaction.IGNORE and fixed entities).
const IGNORED = new Set([
  "custom:piston_arm",
  "minecraft:area_effect_cloud",
  "minecraft:ender_dragon",
  "minecraft:evocation_fang",
  "minecraft:leash_knot",
  "minecraft:lightning_bolt",
  "minecraft:painting",
  "minecraft:shulker",
]);
const IGNORED_NAMESPACE = /^debugstick:/; // the debug stick's glass entity has no physics

const NO_COLLISION = /^minecraft:([a-z]+_)?rail$/;

/** Collision box of a block in the cell at `pos`, undefined when entities pass through it. */
function blockBox(pos, id, permutation) {
  if (NO_COLLISION.test(id)) return undefined;
  let low = 0;
  let high = 1;
  if (id === HONEY) {
    high = 0.9375;
  } else if (id.endsWith("_carpet")) {
    high = 0.0625;
  } else if (id.endsWith("_slab") && !id.includes("double_")) {
    if (permutation?.getState("minecraft:vertical_half") === "top") low = 0.5;
    else high = 0.5;
  }
  return {
    min: { x: pos.x, y: pos.y + low, z: pos.z },
    max: { x: pos.x + 1, y: pos.y + high, z: pos.z + 1 },
  };
}

/** The volume covered by `box` on its way there from one step back. */
function swept(box, vector) {
  const min = {};
  const max = {};
  for (const a of AXES) {
    min[a] = box.min[a] - Math.max(vector[a], 0);
    max[a] = box.max[a] - Math.min(vector[a], 0);
  }
  return { min, max };
}

function intersects(a, b) {
  return AXES.every((k) => a.min[k] < b.max[k] - TOUCH && a.max[k] > b.min[k] + TOUCH);
}

/** Is the entity box resting on top of the block cell at `pos`? */
function standsOn(box, pos) {
  return (
    box.min.y > pos.y + 0.8 &&
    box.min.y < pos.y + 1.2 &&
    box.min.x < pos.x + 1 &&
    box.max.x > pos.x &&
    box.min.z < pos.z + 1 &&
    box.max.z > pos.z
  );
}

/**
 * What one movement does to an entity. `cells` are the moving blocks as
 * { from, to, id, permutation }, `vector` is the unit step, `box` the entity's
 * { min, max }. Returns { distance, launch }.
 */
export function entityMove(cells, vector, box, onGround = true) {
  const axis = AXES.find((a) => vector[a] !== 0);
  const sign = vector[axis];
  let distance = 0;
  let launch = false;
  for (const { from, to, id, permutation } of cells) {
    if (id === HONEY && axis !== "y" && onGround && standsOn(box, from)) distance = Math.max(distance, 1);
    const target = blockBox(to, id, permutation);
    if (!target || !intersects(box, swept(target, vector))) continue;
    const overlap = sign > 0 ? target.max[axis] - box.min[axis] : box.max[axis] - target.min[axis];
    if (overlap <= 0) continue;
    distance = Math.max(distance, Math.min(overlap, 1) + EXTRA);
    if (id === SLIME) launch = true;
  }
  return { distance, launch };
}

function entityBox(entity) {
  const { center, extent } = entity.getAABB();
  const min = {};
  const max = {};
  for (const a of AXES) {
    min[a] = center[a] - extent[a];
    max[a] = center[a] + extent[a];
  }
  return { min, max };
}

function isPushable(entity) {
  if (IGNORED.has(entity.typeId) || IGNORED_NAMESPACE.test(entity.typeId)) return false;
  // A rider goes where its vehicle goes.
  if (entity.getComponent("minecraft:riding")) return false;
  return !(entity.typeId === "minecraft:player" && String(entity.getGameMode()).toLowerCase() === "spectator");
}

function shift(entity, vector, distance) {
  const { x, y, z } = entity.location;
  const target = { x: x + vector.x * distance, y: y + vector.y * distance, z: z + vector.z * distance };
  try {
    entity.teleport(target, { keepVelocity: true });
  } catch {
    entity.teleport(target);
  }
}

/** Java sets the speed along the movement axis to 1 block per tick and keeps the rest. */
function fling(entity, vector) {
  try {
    const now = entity.getVelocity();
    entity.clearVelocity();
    entity.applyImpulse({ x: vector.x || now.x, y: vector.y || now.y, z: vector.z || now.z });
  } catch {
    entity.applyKnockback({ x: vector.x, z: vector.z }, vector.y);
  }
}

/** Moves every entity in the way of one piston movement. */
export function pushEntities(dimension, cells, vector) {
  if (cells.length === 0 || typeof dimension.getEntities !== "function") return;
  const center = {};
  for (const a of AXES) center[a] = cells.reduce((sum, c) => sum + c.to[a] + 0.5, 0) / cells.length;
  const spread = Math.max(...cells.map((c) => Math.hypot(...AXES.map((a) => c.to[a] + 0.5 - center[a]))));
  for (const entity of dimension.getEntities({ location: center, maxDistance: spread + SEARCH_RADIUS })) {
    try {
      if (!isPushable(entity)) continue;
      const { distance, launch } = entityMove(cells, vector, entityBox(entity), entity.isOnGround !== false);
      if (distance > 0) shift(entity, vector, distance);
      if (launch) fling(entity, vector);
    } catch (error) {
      console.warn(`[custom piston] could not push ${entity.typeId}: ${error}`);
    }
  }
}
