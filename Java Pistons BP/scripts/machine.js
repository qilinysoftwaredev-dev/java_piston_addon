// Pure transition table for the piston state machine. It imports nothing from the
// game, so tests/machine.test.mjs can run it with plain node.
//
// The machine is advanced once per game tick, from the piston's own onTick. All the
// state it needs (state, age, pushed, spit) lives in the block entity, so there are no
// timers to lose on reload and nothing to recover afterwards.
//
//   age = game ticks since the state was entered (0 on the entering tick itself).
//
//   RETRACTED --wanted--> PENDING_EXTEND --1 tick--> EXTENDING (commit: blocks shift now)
//   EXTENDING age 1  : not wanted -> PENDING_RETRACT, spit (cancelled mid-move, head never lands)
//   EXTENDING age 2  : head lands; wanted -> EXTENDED, else PENDING_RETRACT, pull (1.5 tick pulse)
//   EXTENDED --not wanted--> PENDING_RETRACT --1 tick--> RETRACTING (commit: pull unless spit)
//   RETRACTING age 2 : done -> RETRACTED
//
// A pulse of 1 or 2 game ticks therefore spits, 3 or more pulls.
//
// The piston block's own state (java_pistons:piston_state: retracted / moving / extended) is written by
// main.js along the way: moving from a commit until the head lands or is home, extended from the
// landing until the next retract commit, retracted otherwise.

export const State = Object.freeze({
  RETRACTED: "retracted",
  PENDING_EXTEND: "pending_extend",
  BLOCKED: "blocked",
  EXTENDING: "extending",
  EXTENDED: "extended",
  PENDING_RETRACT: "pending_retract",
  RETRACTING: "retracting",
});

export const START_DELAY_TICKS = 1; // wait between noticing a change and committing the move
export const MOVE_TICKS = 2; // ticks the arm takes; the move is settled after this many
export const SETTLE_TICKS = 1; // ticks after a write to the piston's own block state during which getRedstonePower is unreliable

const TRANSIENT = new Set([State.PENDING_EXTEND, State.EXTENDING, State.PENDING_RETRACT, State.RETRACTING]);
export const isTransient = (state) => TRANSIENT.has(state);

/**
 * @param {{state: string, age: number, pushed: boolean, spit: boolean}} rec
 * @param {{wanted: boolean, canPush: boolean}} input  canPush only matters in PENDING_EXTEND / BLOCKED
 * @returns {{state: string, spit: boolean, action: null|"extend"|"glide"|"place_head"|"retract"|"finish_retract"}}
 */
export function advance(rec, { wanted, canPush }) {
  const { state, age } = rec;
  const stay = (action = null) => ({ state, spit: rec.spit, action });
  const go = (next, action = null, spit = rec.spit) => ({ state: next, spit, action });

  switch (state) {
    case State.RETRACTED:
      return wanted ? go(State.PENDING_EXTEND) : stay();

    case State.PENDING_EXTEND:
      // No power check here: the extension was already decided when it was queued.
      if (age < START_DELAY_TICKS) return stay();
      return canPush ? go(State.EXTENDING, "extend", false) : go(State.BLOCKED);

    case State.BLOCKED:
      if (!wanted) return go(State.RETRACTED);
      return canPush ? go(State.EXTENDING, "extend", false) : stay();

    case State.EXTENDING:
      if (age < 1) return stay();
      if (age < MOVE_TICKS) {
        // Cancelled mid-move. Whatever was pushed stays pushed (spit); a piston that pushed
        // nothing still pulls the block behind the empty cell.
        if (!wanted) return go(State.PENDING_RETRACT, null, rec.pushed);
        return stay("glide");
      }
      return wanted
        ? go(State.EXTENDED, "place_head")
        : go(State.PENDING_RETRACT, "place_head", false);

    case State.EXTENDED:
      return wanted ? stay() : go(State.PENDING_RETRACT, null, false);

    case State.PENDING_RETRACT:
      if (age < START_DELAY_TICKS) return stay();
      return go(State.RETRACTING, "retract");

    case State.RETRACTING:
      if (age < 1) return stay();
      if (age < MOVE_TICKS) return stay("glide");
      return go(State.RETRACTED, "finish_retract");

    default:
      return go(State.RETRACTED);
  }
}
