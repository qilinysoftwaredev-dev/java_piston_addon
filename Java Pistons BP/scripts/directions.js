// Direction tables shared by main.js, structure.js and redstone.js. No game imports, so the
// pure modules can be tested with plain node.

export const DIRECTIONS = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
};

// Same order as Java's Direction.values(); the structure resolver walks neighbors in this order.
export const DIRECTION_NAMES = Object.keys(DIRECTIONS);

export const HORIZONTAL = ["north", "south", "west", "east"];

export const OPPOSITE = {
  down: "up",
  up: "down",
  north: "south",
  south: "north",
  west: "east",
  east: "west",
};

export const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const scale = (v, n) => ({ x: v.x * n, y: v.y * n, z: v.z * n });
export const axisOf = (name) => (name === "up" || name === "down" ? "y" : name === "north" || name === "south" ? "z" : "x");
