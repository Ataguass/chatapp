export function createSingleFlight<Key, Value>() {
  const pending = new Map<Key, Promise<Value>>();
  return (key: Key, work: () => Promise<Value>): Promise<Value> => {
    const active = pending.get(key);
    if (active) return active;
    const result = Promise.resolve().then(work).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  };
}
