/**
 * Requests that have to keep their order.
 *
 * The engine handles requests side by side, so nothing slow elsewhere can hold
 * up Stop or an answer. What changes one session still happens in the order it
 * was asked for: the UI switches the model and sends a message right after it,
 * without waiting in between, and the message belongs to the new model.
 */
import { CALLED_OFF } from "@orchestrator/protocol";

/** How long Stop waits for a message sent just before it. */
const PATIENCE_MS = 500;

/** A request in its lane. */
export class Turn {
  stopped = false;

  /**
   * Throws when Stop came first. Ask right before the request leaves for the
   * worker, with nothing awaited in between.
   */
  assertWanted(): void {
    if (this.stopped) throw new Error(CALLED_OFF.prompt);
  }
}

interface Lane {
  /** Settles when everything asked so far is over. Never rejects. */
  tail: Promise<unknown>;
  open: Set<Turn>;
}

export class RequestLanes {
  readonly #lanes = new Map<string, Lane>();

  /** Run `task` when what was asked before it is over, however that went. */
  run<T>(key: string, task: (turn: Turn) => Promise<T>): Promise<T> {
    const lane = this.#lane(key);
    const turn = new Turn();
    lane.open.add(turn);
    const result = lane.tail.then(() => task(turn)).finally(() => lane.open.delete(turn));
    this.#extend(key, lane, result);
    return result;
  }

  /**
   * For Stop and Close. Normally they take their turn too, or Stop pressed
   * right after Enter would find nothing to stop. But they do not wait long, and
   * what they overtake is not sent any more. Later requests wait for them.
   */
  interrupt<T>(key: string, task: () => Promise<T>): Promise<T> {
    const lane = this.#lane(key);
    const ahead = [...lane.open];
    const result = Promise.race([lane.tail, Bun.sleep(PATIENCE_MS)]).then(() => {
      for (const turn of ahead) turn.stopped = true;
      return task();
    });
    this.#extend(key, lane, Promise.allSettled([lane.tail, result]));
    return result;
  }

  #lane(key: string): Lane {
    let lane = this.#lanes.get(key);
    if (!lane) {
      lane = { tail: Promise.resolve(), open: new Set() };
      this.#lanes.set(key, lane);
    }
    return lane;
  }

  #extend(key: string, lane: Lane, last: Promise<unknown>): void {
    const tail = last.then(
      () => {},
      () => {},
    );
    lane.tail = tail;
    void tail.then(() => {
      if (lane.tail === tail) this.#lanes.delete(key);
    });
  }
}
