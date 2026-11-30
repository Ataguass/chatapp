import type { CallInvitation } from "@messaging/contracts";
import type { CallPhase } from "./protocol";

export type CallView = CallInvitation & {
  phase: CallPhase;
  local?: MediaStream;
  remote?: MediaStream;
  hasCamera: boolean;
  activeAt?: number;
  issue?: string;
  resumeRequired?: boolean;
  outgoing: boolean;
};

function sameView(left: CallView | null, right: CallView | null) {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(right) as (keyof CallView)[];
  return keys.length === Object.keys(left).length && keys.every(key => Object.is(left[key], right[key]));
}

export function createCallViewStore() {
  let view: CallView | null = null;
  let historyVersion = 0;
  const subscribers = new Set<() => void>();
  function notify() { for (const listener of subscribers) listener(); }

  return {
    getView: () => view,
    isBusy: () => view !== null,
    getHistoryVersion: () => historyVersion,
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    setView(next: CallView | null) {
      if (sameView(view, next)) return;
      view = next;
      notify();
    },
    refreshHistory() {
      historyVersion++;
      notify();
    },
  };
}
