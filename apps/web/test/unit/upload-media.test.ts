import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadMedia } from "../../lib/upload-media.ts";

test("repeated upload progress emits each display value once and releases XHR handlers", async t => {
  let transport: TestUpload;
  class TestUpload {
    status = 201;
    responseText = '{"id":"sample"}';
    upload = { onprogress: null as ((event: Pick<ProgressEvent, "lengthComputable" | "loaded" | "total">) => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    constructor() { transport = this; }
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {}
    abort() { this.onabort?.(); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { value: TestUpload, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });

  const emitted: (number | null)[] = [];
  const action = uploadMedia<{ id: string }>("test", new File(["synthetic"], "audio.wav"),
    new Headers(), new AbortController().signal, progress => emitted.push(progress));
  for (let total = 0; total < 40; total++) transport!.upload.onprogress?.({ lengthComputable: true, loaded: 0, total: 0 });
  for (let loaded = 0; loaded <= 1000; loaded++) transport!.upload.onprogress?.({ lengthComputable: true, loaded, total: 1000 });
  transport!.onload?.();
  assert.deepEqual(await action, { id: "sample" });
  assert.equal(emitted.length, 102);
  assert.equal(emitted[0], null);
  assert.equal(emitted.at(-1), 100);
  assert.equal(transport!.upload.onprogress, null);
  assert.equal(transport!.onload, null);

  const controller = new AbortController();
  const reason = new DOMException("Cancelled in fixture", "AbortError");
  const cancelled = uploadMedia("test", new File([], "audio.wav"), new Headers(), controller.signal, () => {});
  controller.abort(reason);
  await assert.rejects(cancelled, error => error === reason);
  assert.equal(transport!.onabort, null);
  assert.equal(transport!.upload.onprogress, null);
});
