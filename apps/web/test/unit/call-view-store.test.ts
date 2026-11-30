import assert from "node:assert/strict";
import { test } from "node:test";
import { createCallViewStore, type CallView } from "../../lib/calls/view-store.ts";

const incoming: CallView = { callId: "call", conversationId: "chat", callerId: "caller", kind: "video",
  phase: "incoming", outgoing: false, hasCamera: false };

test("call snapshot stays stable across identical media notifications", () => {
  const store = createCallViewStore();
  let updates = 0;
  const stop = store.subscribe(() => { updates++; });
  assert.equal(store.isBusy(), false);
  store.setView(incoming);
  assert.equal(store.isBusy(), true);
  store.setView({ ...incoming });
  assert.equal(store.getView(), incoming);
  assert.equal(updates, 1);

  store.setView({ ...incoming, hasCamera: true });
  assert.equal(store.getView()?.hasCamera, true);
  assert.equal(updates, 2);

  stop();
  store.setView(null);
  assert.equal(store.isBusy(), false);
  assert.equal(updates, 2);
});

test("ending a call and refreshing history have independent snapshots", () => {
  const store = createCallViewStore();
  store.setView(incoming);
  store.refreshHistory();
  assert.equal(store.getHistoryVersion(), 1);
  assert.equal(store.getView(), incoming);

  store.setView(null);
  assert.equal(store.getHistoryVersion(), 1);
  assert.equal(store.getView(), null);
});
