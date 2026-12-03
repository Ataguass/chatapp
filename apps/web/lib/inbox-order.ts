import type { PublicMessage } from "@messaging/contracts";

export function orderInboxEntries<Entry extends { id: string; createdAt: string }>(
  entries: readonly Entry[],
  timelines: Readonly<Record<string, readonly PublicMessage[]>>,
) {
  return entries.map(entry => {
    const latest = timelines[entry.id]?.at(-1);
    return { entry, latest, activity: Date.parse(latest?.createdAt ?? entry.createdAt) };
  }).sort((left, right) => {
    const activity = right.activity - left.activity;
    if (activity) return activity;
    // RC3 positions belong to individual conversations. IDs only break timestamp ties.
    return left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0;
  });
}
