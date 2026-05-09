// semaphore.ts — async semaphore for bounding worker concurrency.
//
// `acquire()` returns a `release` function. Hold the slot for the duration of
// your work, then call `release()`. If all slots are taken, the returned
// promise stays pending and resolves once a peer releases.
//
// Zero deps. FIFO ordering — first awaiter to call acquire is first served.

export interface Semaphore {
  /** number of slots configured at construction */
  readonly size: number;
  /** slots currently in use */
  readonly inUse: number;
  /** awaiters currently waiting for a slot */
  readonly waiting: number;
  /** acquire a slot; resolves with the matching release function */
  acquire(): Promise<() => void>;
}

export function createSemaphore(size: number): Semaphore {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`semaphore size must be a positive integer (got ${size})`);
  }

  let inUse = 0;
  const queue: Array<(release: () => void) => void> = [];

  function makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // hand the slot to the next awaiter rather than decrementing+racing
      const next = queue.shift();
      if (next) {
        next(makeRelease());
      } else {
        inUse--;
      }
    };
  }

  return {
    get size() {
      return size;
    },
    get inUse() {
      return inUse;
    },
    get waiting() {
      return queue.length;
    },
    acquire(): Promise<() => void> {
      if (inUse < size) {
        inUse++;
        return Promise.resolve(makeRelease());
      }
      return new Promise<() => void>((resolve) => {
        queue.push(resolve);
      });
    },
  };
}
