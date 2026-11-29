import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprintFile, matchesAttachment, mediaSelectionError, privateMediaUrl, storyCaptionHeader } from "../../lib/media.ts";

test("private media links resolve only through the same-origin attachment and story routes", () => {
  const id = "8e790367-ef56-4792-85cc-04dcd64474c8";
  assert.equal(privateMediaUrl(`/v1/stories/${id}/media`), `/api/backend/stories/${id}/media`);
  assert.equal(privateMediaUrl(`/v1/conversations/${id}/attachments/${id}`), `/api/backend/conversations/${id}/attachments/${id}`);
  for (const path of ["https://example.org/a.png", "//example.org/a.png", "/v1/stories/../media", "/v1/users/me"]) {
    assert.equal(privateMediaUrl(path), null);
  }
});

test("file selection applies RC3 media categories and upload limits", () => {
  assert.equal(mediaSelectionError({ type: "image/png", size: 10 * 1024 ** 2 }, "message"), null);
  assert.match(mediaSelectionError({ type: "image/png", size: 10 * 1024 ** 2 + 1 }, "message")!, /10 MiB/);
  assert.match(mediaSelectionError({ type: "audio/mpeg", size: 1 }, "story")!, /photo or MP4/);
  assert.match(mediaSelectionError({ type: "image/png", size: 0 }, "story")!, /empty/);
});

test("attachment recovery requires exact matching bytes and never keeps the file in the stored record", async () => {
  const original = new File(["abc"], "map.pdf", { type: "application/pdf" });
  const fingerprint = await fingerprintFile(original);
  assert.ok(fingerprint?.sha256);
  assert.equal(await matchesAttachment(original, fingerprint), true);
  assert.equal(await matchesAttachment(new File(["xyz"], "map.pdf", { type: "application/pdf" }), fingerprint), false);
  assert.equal(await matchesAttachment(new File(["abc"], "other.pdf", { type: "application/pdf" }), fingerprint), false);
  assert.equal(await matchesAttachment(original, undefined), false);
});

test("RC3 story captions fit the existing header contract", () => {
  assert.equal(storyCaptionHeader(" Morning on the lake "), "Morning on the lake");
  assert.equal(storyCaptionHeader(""), "");
  assert.equal(storyCaptionHeader("Lake\nbridge"), null);
  assert.equal(storyCaptionHeader("Morning 🌲"), null);
});
