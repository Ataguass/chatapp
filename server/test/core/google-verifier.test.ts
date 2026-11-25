import assert from "node:assert/strict";
import test from "node:test";
import { createFirebaseGoogleVerifier, createGoogleVerifier } from "../../src/modules/auth/google-verifier.ts";

const projectId = "chatapp-test";
const now = 1_800_000_000;
const issuer = "https://securetoken.google.com/chatapp-test";
const googleClaims = {
  identities: { "google.com": ["google-subject"], email: ["old@example.com"] },
  sign_in_provider: "google.com",
};
const verifiedToken = {
  aud: projectId,
  auth_time: now - 20,
  exp: now + 100,
  iat: now - 5,
  iss: issuer,
  sub: "firebase-uid",
  uid: "firebase-uid",
  email: "old@example.com",
  firebase: googleClaims,
};
const invalidProof = { status: 401, code: "invalid_google_proof" };

test("Google proof uses the provider subject even after the email changes", async () => {
  const tokens = [verifiedToken, {
    ...verifiedToken,
    email: "new@example.com",
    firebase: { ...googleClaims, identities: { ...googleClaims.identities, email: ["new@example.com"] } },
  }];
  const verifier = createGoogleVerifier(projectId, {
    async verifyIdToken(idToken, checkRevoked) {
      assert.equal(checkRevoked, true);
      return idToken === "old-token" ? tokens[0] : tokens[1];
    },
  }, () => now);
  const proof = {
    projectId: "chatapp-test",
    subject: "google-subject",
    firebaseUid: "firebase-uid",
    authenticatedAt: 1_799_999_980,
  };
  assert.deepEqual(await verifier.verify("old-token"), proof);
  assert.deepEqual(await verifier.verify("new-token"), proof);
});

for (const code of [
  "auth/argument-error", "auth/invalid-id-token", "auth/id-token-expired",
  "auth/id-token-revoked", "auth/user-disabled", "auth/user-not-found",
]) {
  test(`Google proof rejects Firebase error ${code}`, async () => {
    const verifier = createGoogleVerifier(projectId, {
      async verifyIdToken() { throw Object.assign(new Error("provider details"), { code }); },
    }, () => now);
    await assert.rejects(() => verifier.verify("token"), invalidProof);
  });
}

const invalidClaims = [
  ["a different audience", { aud: "different-project" }],
  ["a different issuer", { iss: "https://securetoken.google.com/different-project" }],
  ["multiple Google subjects", { firebase: { ...googleClaims, identities: { "google.com": ["one", "two"] } } }],
  ["no Google subject", { firebase: { ...googleClaims, identities: {} } }],
  ["a blank Google subject", { firebase: { ...googleClaims, identities: { "google.com": [" "] } } }],
  ["a non-Google sign-in", { firebase: { ...googleClaims, sign_in_provider: "password" } }],
  ["a sign-in more than five minutes old", { auth_time: now - 301 }],
  ["a future sign-in", { auth_time: now + 1 }],
] as const;

for (const [scenario, claims] of invalidClaims) {
  test(`Google proof rejects ${scenario}`, async () => {
    const verifier = createGoogleVerifier(projectId, {
      async verifyIdToken() { return { ...verifiedToken, ...claims }; },
    }, () => now);
    await assert.rejects(() => verifier.verify("token"), invalidProof);
  });
}

test("Google proof accepts a sign-in exactly five minutes old", async () => {
  const verifier = createGoogleVerifier(projectId, {
    async verifyIdToken() { return { ...verifiedToken, auth_time: 1_799_999_700 }; },
  }, () => now);
  assert.equal((await verifier.verify("token")).authenticatedAt, 1_799_999_700);
});

for (const [code, message] of [
  ["auth/internal-error", "private provider details"],
  ["auth/argument-error", "Error fetching public keys for Google certs: upstream failure"],
  ["auth/argument-error", "Error while making request: private network details"],
]) {
  test(`a Firebase outage (${message}) returns a recoverable error without provider details`, async () => {
    const verifier = createGoogleVerifier(projectId, {
      async verifyIdToken() { throw Object.assign(new Error(message), { code }); },
    }, () => now);
    await assert.rejects(() => verifier.verify("token"), {
      status: 503,
      code: "auth_temporarily_unavailable",
      message: "auth_temporarily_unavailable",
    });
  });
}

test("the production verifier cannot use Firebase Auth emulator mode", (t) => {
  const previous = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
  t.after(() => {
    if (previous === undefined) delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    else process.env.FIREBASE_AUTH_EMULATOR_HOST = previous;
  });
  assert.throws(() => createFirebaseGoogleVerifier(projectId, "unused-credentials.json"), {
    message: "Firebase Auth emulator mode is unsupported for Google authentication",
  });
});
