const locks = new Map<string, Promise<unknown>>();

/** Run `fn` after every earlier call with the same key has settled (in-process mutex per key). */
export function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  // The caller gets `run` (and its rejection); the chain only needs to know when it settled.
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}
