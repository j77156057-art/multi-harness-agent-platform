// Shared primitives for the three worker provisioners (window / admin / assistant).
//
// The lock is per process and per key: two "ensure this worker" calls must not
// race past the process probe and spawn the same (harness, group) twice. A probe
// failure is different from "no process found": pgrep exits 1 when it finds no
// match, while every other failure means we do not know. That case is returned
// to the caller as a failure, never silently treated as an empty process list.
export function createKeyedLock() {
  const tails = new Map();
  return function withKeyLock(key, work) {
    const previous = tails.get(key) || Promise.resolve();
    const result = previous.then(work, work);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

/** pgrep exits 1 when there is no match; that is the only safe empty result. */
export function probeFoundNothing(error) {
  return Boolean(error && (error.code === 1 || error.code === '1'));
}
