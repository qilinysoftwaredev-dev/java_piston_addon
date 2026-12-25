// Which blocks a piston moves, ported from Java's PistonStructureResolver, so slime and honey
// blocks behave like vanilla: they drag every neighboring block (except across the push axis'
// own line, which is walked separately) along, slime and honey do not stick to each other,
// anything that cannot move is simply left behind, and at most 12 blocks move at once.
//
// It imports nothing from the game. main.js describes each cell through world.at(pos):
//
//   { kind: "air" | "normal" | "destroy" | "block", sticky?: "slime" | "honey", pushOnly?: true }
//
//   air      nothing there, ends a line
//   normal   can be pushed or pulled
//   destroy  is destroyed (drops) when something is pushed into it, but never moved
//   block    cannot move: obsidian, extended pistons, containers, the world edge, ...
//
//   pushOnly (glazed terracotta) moves only when something pushes into it along the line of
//            movement: it is never pulled, and slime and honey do not drag it.

import { DIRECTIONS, DIRECTION_NAMES, OPPOSITE, add, scale, axisOf } from "./directions.js";

export const PUSH_LIMIT = 12;

const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
const keyOf = (p) => `${p.x},${p.y},${p.z}`;

/**
 * @param world       { at(pos) -> cell } as described above
 * @param pistonPos   position of the piston base
 * @param facing      direction the head points
 * @param extending   true: the head pushes, false: a sticky piston pulls the block behind the head's cell
 * @returns {{ ok: boolean, push: {x,y,z}[], destroy: {x,y,z}[] }}
 *          ok is false when the move is blocked. push are the cells that move one step in the
 *          push direction (the facing when extending, the opposite when pulling).
 */
export function resolveStructure(world, pistonPos, facing, extending) {
  const pushDir = extending ? facing : OPPOSITE[facing];
  const step = DIRECTIONS[pushDir];
  const back = DIRECTIONS[OPPOSITE[pushDir]];
  const startPos = extending
    ? add(pistonPos, DIRECTIONS[facing])
    : add(pistonPos, scale(DIRECTIONS[facing], 2));

  const cache = new Map();
  const at = (pos) => {
    const key = keyOf(pos);
    let cell = cache.get(key);
    if (!cell) {
      cell = world.at(pos) ?? { kind: "block" };
      cache.set(key, cell);
    }
    return cell;
  };

  const toPush = [];
  const toDestroy = [];
  const indexOf = (pos) => toPush.findIndex((p) => same(p, pos));

  // PistonBaseBlock.isPushable. `along`: the movement is straight into the block (PUSH_ONLY).
  const pushable = (cell, allowDestroy, along) => {
    if (cell.pushOnly) return along;
    return cell.kind === "air" || cell.kind === "normal" || (cell.kind === "destroy" && allowDestroy);
  };
  const isSticky = (cell) => Boolean(cell.sticky);
  const canStickToEachOther = (a, b) => {
    if (a.sticky === "honey" && b.sticky === "slime") return false;
    if (a.sticky === "slime" && b.sticky === "honey") return false;
    return isSticky(a) || isSticky(b);
  };

  function reorderListAtCollision(offsets, index) {
    const head = toPush.slice(0, index);
    const tail = toPush.slice(toPush.length - offsets);
    const middle = toPush.slice(index, toPush.length - offsets);
    toPush.length = 0;
    toPush.push(...head, ...tail, ...middle);
  }

  function addBlockLine(origin, along) {
    let cell = at(origin);
    if (cell.kind === "air") return true;
    if (!pushable(cell, false, along)) return true; // does not stick, is just left behind
    if (same(origin, pistonPos)) return true;
    if (indexOf(origin) > -1) return true;

    let i = 1;
    if (i + toPush.length > PUSH_LIMIT) return false;
    // A sticky block drags the blocks behind it (against the push direction) along.
    while (isSticky(cell)) {
      const pos = add(origin, scale(back, i));
      const previous = cell;
      cell = at(pos);
      if (cell.kind === "air" || !canStickToEachOther(previous, cell) || !pushable(cell, false, false) || same(pos, pistonPos)) {
        break;
      }
      i += 1;
      if (i + toPush.length > PUSH_LIMIT) return false;
    }

    let behind = 0;
    for (let k = i - 1; k >= 0; k--) {
      toPush.push(add(origin, scale(back, k)));
      behind += 1;
    }

    // Then walk forward until the line ends in air (or something destroyable).
    for (let j = 1; ; j++) {
      const pos = add(origin, scale(step, j));
      const existing = indexOf(pos);
      if (existing > -1) {
        reorderListAtCollision(behind, existing);
        for (let k = 0; k <= existing + behind; k++) {
          const queued = toPush[k];
          if (isSticky(at(queued)) && !addBranchingBlocks(queued)) return false;
        }
        return true;
      }
      cell = at(pos);
      if (cell.kind === "air") return true;
      if (!pushable(cell, true, true) || same(pos, pistonPos)) return false;
      if (cell.kind === "destroy") {
        toDestroy.push(pos);
        return true;
      }
      if (toPush.length >= PUSH_LIMIT) return false;
      toPush.push(pos);
      behind += 1;
    }
  }

  // Everything next to a sticky block (not along the push axis) comes along as its own line.
  function addBranchingBlocks(from) {
    const cell = at(from);
    for (const name of DIRECTION_NAMES) {
      if (axisOf(name) === axisOf(pushDir)) continue;
      const pos = add(from, DIRECTIONS[name]);
      if (canStickToEachOther(at(pos), cell) && !addBlockLine(pos, false)) return false;
    }
    return true;
  }

  const failed = { ok: false, push: [], destroy: [] };
  const start = at(startPos);
  if (!pushable(start, false, extending)) {
    if (extending && start.kind === "destroy") return { ok: true, push: [], destroy: [startPos] };
    return failed;
  }
  if (!addBlockLine(startPos, true)) return failed;
  for (let i = 0; i < toPush.length; i++) {
    const pos = toPush[i];
    if (isSticky(at(pos)) && !addBranchingBlocks(pos)) return failed;
  }
  return { ok: true, push: toPush, destroy: toDestroy };
}
