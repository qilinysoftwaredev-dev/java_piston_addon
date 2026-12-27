// Run with:  node tests/entities.test.mjs
import assert from "node:assert/strict";
import { pushWithBlocks, pushWithHead } from "../CustomPiston_BP/scripts/entities.js";

// An entity `width` x `height` standing at (x, y, z), recording what is done to it.
function entity(x, y, z, { width = 0.6, height = 1.8, type = "minecraft:zombie" } = {}) {
  const e = {
    typeId: type,
    location: { x, y, z },
    impulse: undefined,
    knockback: undefined,
    getAABB: () => ({
      center: { x: e.location.x, y: e.location.y + height / 2, z: e.location.z },
      extent: { x: width / 2, y: height / 2, z: width / 2 },
    }),
    getComponent: () => undefined,
    getGameMode: () => "Survival",
    getVelocity: () => ({ x: 0, y: 0, z: 0 }),
    // Like the game, which throws when a player is teleported with keepVelocity.
    teleport: (l, options) => {
      if (type === "minecraft:player" && options?.keepVelocity !== undefined) {
        throw new Error("keepVelocity is not supported for player teleportation.");
      }
      e.location = l;
    },
    applyImpulse: (v) => void (e.impulse = v),
    applyKnockback: (h, v) => void (e.knockback = [h, v]),
  };
  return e;
}
const world = (...entities) => ({ getEntities: () => entities });
const open = () => true;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
const move = (x, y, z, dx, dy, dz, id = "minecraft:stone") => ({
  from: { x, y, z },
  to: { x: x + dx, y: y + dy, z: z + dz },
  id,
});
const origin = { x: 0, y: 0, z: 0 };

// An upward head lifts whatever stands on the piston, in two half steps.
{
  const e = entity(0.5, 1, 0.5);
  pushWithHead(world(e), origin, "up", 0.5, open);
  near(e.location.y, 1.51);
  pushWithHead(world(e), origin, "up", 1, open);
  near(e.location.y, 2.01);
}

// A pushed block moves an entity out of its destination. Without slime there is no launch.
{
  const e = entity(2.5, 0, 0.5);
  pushWithBlocks(world(e), [move(1, 0, 0, 1, 0, 0)], "east", { extending: true, isPassable: open });
  near(e.location.x, 3.31);
  assert.equal(e.impulse, undefined);
}

// Slime launches on a push, not on a pull, without teleporting. Players get knockback.
for (const extending of [true, false]) {
  const mob = entity(0.5, 2, 0.5);
  const player = entity(0.5, 2, 0.5, { type: "minecraft:player" });
  pushWithBlocks(world(mob, player), [move(0, 1, 0, 0, 1, 0, "minecraft:slime")], "up", { extending, isPassable: open });
  near(mob.location.y, extending ? 2 : 3.01);
  near(player.location.y, extending ? 2 : 3.01);
  assert.deepEqual(mob.impulse, extending ? { x: 0, y: 1, z: 0 } : undefined);
  assert.deepEqual(player.knockback, extending ? [{ x: 0, z: 0 }, 1] : undefined);
}

// Honey carries what stands on it sideways; other blocks leave it where it is.
for (const [id, x] of [["minecraft:honey_block", 2.5], ["minecraft:stone", 1.5]]) {
  const e = entity(1.5, id === "minecraft:stone" ? 1 : 15 / 16, 0.5);
  pushWithBlocks(world(e), [move(1, 0, 0, 1, 0, 0, id)], "east", { extending: true, isPassable: open });
  near(e.location.x, x);
}

// A wall stops the push.
{
  const e = entity(2.5, 0, 0.5);
  pushWithBlocks(world(e), [move(1, 0, 0, 1, 0, 0)], "east", { extending: true, isPassable: (p) => p.x < 3 });
  near(e.location.x, 2.7);
}

// Rails have no collision, and the arm entity is never pushed.
{
  const e = entity(2.5, 0, 0.5);
  const arm = entity(2.5, 0, 0.5, { type: "java_pistons:piston_arm" });
  pushWithBlocks(world(e), [move(1, 0, 0, 1, 0, 0, "minecraft:rail")], "east", { extending: true, isPassable: open });
  pushWithBlocks(world(arm), [move(1, 0, 0, 1, 0, 0)], "east", { extending: true, isPassable: open });
  near(e.location.x, 2.5);
  near(arm.location.x, 2.5);
}

console.log("entity push tests passed");
