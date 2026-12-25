// Run with:  node tests/entities.test.mjs
import assert from "node:assert/strict";
import { entityMove, pushEntities } from "../CustomPiston_BP/scripts/entities.js";

const east = { x: 1, y: 0, z: 0 };
const up = { x: 0, y: 1, z: 0 };
const cell = (from, vector, id = "minecraft:stone", permutation) => ({
  from,
  to: { x: from.x + vector.x, y: from.y + vector.y, z: from.z + vector.z },
  id,
  permutation,
});
const box = (x, y, z, width = 0.6, height = 1.8) => ({
  min: { x: x - width / 2, y, z: z - width / 2 },
  max: { x: x + width / 2, y: y + height, z: z + width / 2 },
});
const near = (actual, expected, text) => assert.ok(Math.abs(actual - expected) < 1e-9, `${text}: ${actual} != ${expected}`);
const origin = { x: 0, y: 0, z: 0 };

// In front of a block moving east: moved clear of its final position.
near(entityMove([cell(origin, east)], east, box(1.5, 0, 0.5)).distance, 2 - 1.2 + 0.01, "in the way");
// Past the destination, beside it, or on top of a sideways block: untouched.
near(entityMove([cell(origin, east)], east, box(2.4, 0, 0.5)).distance, 0, "beyond");
near(entityMove([cell(origin, east)], east, box(1.5, 0, 1.4)).distance, 0, "beside");
near(entityMove([cell(origin, east)], east, box(0.5, 1, 0.5)).distance, 0, "riding on stone");
// Standing on a block pushed up: lifted a full block.
near(entityMove([cell(origin, up)], up, box(0.5, 1, 0.5)).distance, 1.01, "lifted");
// A short item on a bottom slab pushed up is lifted too.
const slab = { getState: () => "bottom" };
near(entityMove([cell(origin, up, "minecraft:oak_slab", slab)], up, box(0.5, 0.5, 0.5, 0.25, 0.25)).distance, 1.01, "slab");
// Rails have no collision.
near(entityMove([cell(origin, east, "minecraft:rail")], east, box(1.5, 0, 0.5)).distance, 0, "rail");
// Slime launches, stone does not.
assert.equal(entityMove([cell(origin, up, "minecraft:slime")], up, box(0.5, 1, 0.5)).launch, true);
assert.equal(entityMove([cell(origin, up)], up, box(0.5, 1, 0.5)).launch, false);
// Honey carries what stands on it sideways, stone and airborne entities are not carried.
near(entityMove([cell(origin, east, "minecraft:honey_block")], east, box(0.5, 0.9375, 0.5)).distance, 1, "honey");
near(entityMove([cell(origin, east, "minecraft:honey_block")], east, box(0.5, 0.9375, 0.5), false).distance, 0, "airborne");

// The glue code: moves, launches and skips the right entities.
const made = (typeId, x, extra = {}) => {
  const entity = {
    typeId,
    location: { x, y: 0, z: 0.5 },
    isOnGround: true,
    moved: undefined,
    impulse: undefined,
    getAABB: () => ({ center: { x, y: 0.9, z: 0.5 }, extent: { x: 0.3, y: 0.9, z: 0.3 } }),
    getComponent: () => undefined,
    getGameMode: () => "Survival",
    teleport(l) { entity.moved = l; },
    getVelocity: () => ({ x: 0, y: -0.1, z: 0 }),
    clearVelocity() {},
    applyImpulse(v) { entity.impulse = v; },
    ...extra,
  };
  return entity;
};
const zombie = made("minecraft:zombie", 1.5);
const arm = made("custom:piston_arm", 1.5);
const spectator = made("minecraft:player", 1.5, { getGameMode: () => "Spectator" });
const rider = made("minecraft:player", 1.5, { getComponent: () => ({}) });
pushEntities({ getEntities: () => [zombie, arm, spectator, rider] }, [cell(origin, east, "minecraft:slime")], east);
near(zombie.moved.x, 2.31, "teleported");
assert.deepEqual(zombie.impulse, { x: 1, y: -0.1, z: 0 });
for (const e of [arm, spectator, rider]) assert.equal(e.moved, undefined);

console.log("entity tests passed");
