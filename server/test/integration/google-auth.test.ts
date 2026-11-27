import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import express, { type ErrorRequestHandler } from "express";
import { Redis } from "ioredis";
import type { AuthSessionResponse, GoogleSignupGrantResponse } from "@messaging/contracts";
import { createApp } from "../../src/app.ts";
import { settings } from "../../src/config/settings.ts";
import { createAccountLifecycle } from "../../src/modules/auth/account-lifecycle.ts";
import { createGoogleAuthCleanup } from "../../src/modules/auth/google-cleanup.ts";
import { createGoogleRouter } from "../../src/modules/auth/google-router.ts";
import { createGoogleAuthService } from "../../src/modules/auth/google-service.ts";
import { createGoogleVerifier, type GoogleProof, type GoogleVerifier } from "../../src/modules/auth/google-verifier.ts";
import { createAuthRouter } from "../../src/modules/auth/router.ts";
import { createAuthService, HttpError } from "../../src/modules/auth/service.ts";
import { createAuthThrottle } from "../../src/modules/auth/throttle.ts";
import { createConversationService } from "../../src/modules/conversations/service.ts";
import { createAttachmentService } from "../../src/modules/messages/attachments.ts";
import { createMessageService } from "../../src/modules/messages/service.ts";
import { createNotificationService } from "../../src/modules/notifications/service.ts";
import { createUserService } from "../../src/modules/users/service.ts";
import { createPrivateMedia } from "../../src/infrastructure/private-upload.ts";

const config = settings(process.env);
const db = new PrismaClient({ datasourceUrl: config.databaseUrl });
const redis = new Redis(config.redisUrl, { lazyConnect: true });
const auth = createAuthService(db);
const password = "unique Google integration passphrase";
const prefix = "it_g_" + randomUUID().replaceAll("-", "").slice(0, 12);
const projectId = "chatapp-integration-" + prefix;
const proofs = new Map<string, { proof: GoogleProof; beforeVerify?: () => Promise<void> }>();
const verifier: GoogleVerifier = {
  async verify(idToken) {
    const entry = proofs.get(idToken);
    if (!entry) throw new HttpError(401, "invalid_google_proof");
    await entry.beforeVerify?.();
    return entry.proof;
  },
};

const revokedUsers: string[] = [];
const deletedUsers = new Set<string>();
const controls = {
  account: createAccountLifecycle(db),
  throttle: async () => 0,
  revokeSession: () => {},
  revokeUserSessions: (userId: string) => { revokedUsers.push(userId); },
  accountRemoved: () => {},
};

const app = express();
const unexpectedGoogleErrors: string[] = [];
const google = createGoogleAuthService(db, verifier, "enabled");
app.use(express.json({ limit: "16kb", strict: true }));
app.use("/v1/auth", createAuthRouter(auth, { ...controls, google }, createGoogleRouter(auth, google, controls)));
app.use("/password-only/v1/auth", createAuthRouter(auth, controls));
const existing = createGoogleAuthService(db, verifier, "existing");
app.use("/existing/v1/auth",
  createAuthRouter(auth, { ...controls, google: existing }, createGoogleRouter(auth, existing, controls)));
const disabled = createGoogleAuthService(db, verifier, "disabled");
app.use("/disabled/v1/auth",
  createAuthRouter(auth, { ...controls, google: disabled }, createGoogleRouter(auth, disabled, controls)));

let resetCalls = 0;
const runtimeGoogle = {
  ...google,
  resetPassword: (...args: Parameters<typeof google.resetPassword>) => {
    resetCalls++;
    return google.resetPassword(...args);
  },
};
const messages = createMessageService(db);
const runtimeServices = {
  auth, messages,
  authControls: { ...controls, throttle: createAuthThrottle(redis) },
  users: createUserService(db),
  conversations: createConversationService(db),
  attachments: createAttachmentService(db, messages, createPrivateMedia(config.mediaStoragePath, config.mediaLimits)),
  notifications: createNotificationService(db, {}, () => {}),
};
app.use("/runtime-enabled", createApp(async () => true, () => {}, { ...runtimeServices, googleAuth: runtimeGoogle }, ["127.0.0.1"]));
app.use("/runtime-existing", createApp(async () => true, () => {}, { ...runtimeServices, googleAuth: existing }, ["127.0.0.1"]));
app.use("/runtime-disabled", createApp(async () => true, () => {}, runtimeServices, ["127.0.0.1"]));
app.use((_req, res) => { res.status(404).json({ error: "not_found" }); });
const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof HttpError) res.status(error.status).json({ error: error.code });
  else {
    if (error instanceof Prisma.PrismaClientKnownRequestError) unexpectedGoogleErrors.push(error.code);
    next(error);
  }
};
app.use(handleError);
const server = createServer(app);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;

after(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  redis.disconnect();
  const [schema] = await db.$queryRaw<Array<{ migrated: boolean }>>`
    SELECT to_regclass('google_auth_grants') IS NOT NULL AS migrated`;
  if (schema.migrated) {
    await db.googleAuthGrant.deleteMany({ where: { projectId } });
    const digests = [...proofs.values()].map(({ proof }) => {
      const { projectId, subject, firebaseUid, authenticatedAt } = proof;
      return createHash("sha256").update(JSON.stringify([projectId, subject, firebaseUid, authenticatedAt])).digest("hex");
    });
    await db.googleAuthEvent.deleteMany({ where: { eventHash: { in: digests } } });
  }
  await db.user.deleteMany({ where: { OR: [{ username: { startsWith: prefix } }, { id: { in: [...deletedUsers] } }] } });
  await db.$disconnect();
});

function request(path: string, method: string, body?: object, accessToken?: string, deployment = "", source?: string) {
  const headers = new Headers();
  if (body) headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  if (source) headers.set("X-Forwarded-For", source);
  return fetch(baseUrl + deployment + "/v1/auth" + path, { method, headers, body: body && JSON.stringify(body) });
}

async function payload<T>(response: Response, status: number): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body) as T;
}

function freshProof(subject: string = randomUUID(), ageSeconds = 0): GoogleProof {
  return {
    projectId, subject, firebaseUid: `firebase-${subject}`,
    authenticatedAt: Math.floor(Date.now() / 1000) - ageSeconds,
  };
}

function firebaseToken(proof: GoogleProof, beforeVerify?: () => Promise<void>) {
  const idToken = randomUUID();
  proofs.set(idToken, { proof, beforeVerify });
  return idToken;
}

function continueWith(proof: GoogleProof, details: object = {}) {
  return request("/google/continue", "POST", { idToken: firebaseToken(proof), ...details });
}

async function signupGrant(proof = freshProof()): Promise<GoogleSignupGrantResponse> {
  return payload(await continueWith(proof), 202);
}

function signup(signupGrant: string, suffix: string, fields: object = {}) {
  return request("/google/signup", "POST", { signupGrant, username: prefix + suffix, ...fields });
}

async function passwordUser(suffix: string): Promise<AuthSessionResponse> {
  return payload(await request("/register", "POST", { username: prefix + suffix, password }), 201);
}

test("Google signup creates a passwordless account and linked sign-in creates another Chatapp session", async () => {
  const proof = freshProof();
  const { signupGrant, expiresAt } = await payload<GoogleSignupGrantResponse>(
    await continueWith(proof, { platform: "android", deviceName: "  Test phone  " }), 202);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const signedUp = await payload<AuthSessionResponse>(await signup(signupGrant, "_new", {
    username: ` ${prefix.toUpperCase()}_NEW `,
    displayName: "  New display name  ",
    platform: "desktop",
    deviceName: "Should not replace the original device",
  }), 201);
  assert.equal(signedUp.user.username, prefix + "_new");
  assert.equal(signedUp.user.displayName, "New display name");
  const first = await auth.authenticate(signedUp.accessToken);
  assert.deepEqual(await db.userDevice.findUnique({
    where: { id: first.deviceId }, select: { platform: true, deviceName: true },
  }), { platform: "android", deviceName: "Test phone" });
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: signedUp.user.id } })).passwordHash, null);
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, signedUp.accessToken), 200),
    { linked: true, hasPassword: false });
  assert.deepEqual(await payload(await request("/login", "POST", { username: signedUp.user.username, password }), 401),
    { error: "invalid_credentials" });

  const nextProof = { ...proof, authenticatedAt: proof.authenticatedAt - 1 };
  const signedIn = await payload<AuthSessionResponse>(await continueWith(nextProof), 200);
  assert.deepEqual(signedIn.user, signedUp.user);
  assert.notEqual(signedIn.accessToken, signedUp.accessToken);
  assert.deepEqual(await payload(await request("/me", "GET", undefined, signedIn.accessToken), 200), signedUp.user);
  assert.ok((await auth.refresh(signedIn.refreshToken)).accessToken);
  assert.deepEqual(await payload(await continueWith(nextProof), 401), { error: "invalid_google_proof" });
});

test("an email matching a password account username does not associate that account", async () => {
  const legacy = await passwordUser("_legacy");
  const proof = freshProof();
  const { signupGrant } = await payload<GoogleSignupGrantResponse>(
    await continueWith(proof, { email: `${legacy.user.username}@example.test`, displayName: legacy.user.username }), 202);
  const signedUp = await payload<AuthSessionResponse>(await signup(signupGrant, "_separate"), 201);
  assert.notEqual(signedUp.user.id, legacy.user.id);
  assert.deepEqual(await payload(await request("/me", "GET", undefined, legacy.accessToken), 200), legacy.user);
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, legacy.accessToken), 200),
    { linked: false, hasPassword: true });
  const loggedIn = await payload<AuthSessionResponse>(await request("/login", "POST", { username: legacy.user.username, password }), 200);
  assert.equal(loggedIn.user.id, legacy.user.id);
});

test("linking requires the current password and the identity cannot link to a second account", async () => {
  const owner = await passwordUser("_owner");
  const other = await passwordUser("_other");
  const proof = freshProof();
  const link = (accessToken: string, currentPassword: string, event: GoogleProof) =>
    request("/google/link", "POST", { idToken: firebaseToken(event), currentPassword }, accessToken);
  assert.deepEqual(await payload(await link(owner.accessToken, "incorrect passphrase", proof), 401),
    { error: "invalid_current_password" });
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, owner.accessToken), 200),
    { linked: false, hasPassword: true });
  assert.equal((await link(owner.accessToken, password, proof)).status, 204);
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, owner.accessToken), 200),
    { linked: true, hasPassword: true });

  const laterProof = { ...proof, authenticatedAt: proof.authenticatedAt - 1 };
  assert.deepEqual(await payload(await link(other.accessToken, password, laterProof), 409),
    { error: "google_link_conflict" });
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, other.accessToken), 200),
    { linked: false, hasPassword: true });
  assert.equal((await db.googleIdentity.findUniqueOrThrow({
    where: { projectId_subject: { projectId, subject: proof.subject } },
  })).userId, owner.user.id);
});

test("linking rechecks the Chatapp session after the Firebase request", async () => {
  const actor = await passwordUser("_logout");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const idToken = firebaseToken(freshProof(), async () => {
    entered.resolve();
    await resume.promise;
  });
  const pending = request("/google/link", "POST", { idToken, currentPassword: password }, actor.accessToken);
  try {
    await Promise.race([entered.promise, pending.then(response => {
      assert.fail(`Link returned HTTP ${response.status} before reaching the verifier`);
    })]);
    assert.equal((await request("/logout", "POST", undefined, actor.accessToken)).status, 204);
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await payload(await pending, 401), { error: "unauthorized" });
  assert.equal(await db.googleIdentity.count({ where: { userId: actor.user.id } }), 0);
});

test("concurrent authenticated linking requests cannot attach the same Google subject to two accounts", async () => {
  const one = await passwordUser("_race_one"), two = await passwordUser("_race_two");
  const proof = freshProof();
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let arrived = 0;
  const link = (session: AuthSessionResponse, authenticatedAt: number) => request("/google/link", "POST", {
    currentPassword: password,
    idToken: firebaseToken({ ...proof, authenticatedAt }, async () => {
      if (++arrived === 2) both.resolve();
      await release.promise;
    }),
  }, session.accessToken);
  const attempts = [link(one, proof.authenticatedAt), link(two, proof.authenticatedAt - 1)];
  try { await Promise.race([both.promise, ...attempts.map(pending => pending.then(() => assert.fail("Link completed before barrier")))]); }
  finally { release.resolve(); }
  const results = await Promise.all(attempts);
  assert.deepEqual(results.map(result => result.status).sort(), [204, 409]);
  const stored = await db.googleIdentity.findUniqueOrThrow({ where: { projectId_subject: { projectId, subject: proof.subject } } });
  assert.equal(stored.userId, results[0].status === 204 ? one.user.id : two.user.id);
  assert.equal((await request("/me", "GET", undefined, one.accessToken)).status, 200);
  assert.equal((await request("/me", "GET", undefined, two.accessToken)).status, 200);
});

test("a Google-only user cannot unlink the final sign-in method", async () => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_final_method");
  const denied = await request("/google/link", "DELETE", { currentPassword: password }, actor.accessToken);
  assert.deepEqual(await payload(denied, 401), { error: "invalid_current_password" });
  const status = await request("/google/link", "GET", undefined, actor.accessToken);
  assert.deepEqual(await payload(status, 200), { linked: true, hasPassword: false });
});

test("refreshing a Firebase token cannot replay the authentication event across operations", async () => {
  const actor = await passwordUser("_replay");
  const proof = freshProof(undefined, 60);
  const { expiresAt } = await signupGrant(proof);
  assert.equal(Date.parse(expiresAt), (proof.authenticatedAt + 300) * 1000);
  assert.deepEqual(await payload(await continueWith(proof), 401), { error: "invalid_google_proof" });
  const response = await request("/google/link", "POST", {
    idToken: firebaseToken(proof), currentPassword: password,
  }, actor.accessToken);
  assert.deepEqual(await payload(response, 401), { error: "invalid_google_proof" });
});

test("an invalid device does not consume the event", async () => {
  const proof = freshProof();
  assert.deepEqual(await payload(await continueWith(proof, { deviceName: " " }), 400), { error: "invalid_device" });
  assert.ok((await signupGrant(proof)).signupGrant);
});

test("a username collision rolls back signup grant consumption", async () => {
  await passwordUser("_taken");
  const grant = await signupGrant();
  assert.deepEqual(await payload(await signup(grant.signupGrant, "_taken"), 409), { error: "username_taken" });
  const signedUp = await payload<AuthSessionResponse>(await signup(grant.signupGrant, "_retried"), 201);
  assert.equal(signedUp.user.displayName, prefix + "_retried");
  assert.deepEqual(await payload(await signup(grant.signupGrant, "_unused"), 401), { error: "invalid_google_grant" });
});

test("concurrent submissions of one grant create one Chatapp user and one link", async () => {
  const proof = freshProof();
  const grant = await signupGrant(proof);
  const usernames = [prefix + "_racea", prefix + "_raceb"];
  const responses = await Promise.all([signup(grant.signupGrant, "_racea"), signup(grant.signupGrant, "_raceb")]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 401]);
  const winner = await payload<AuthSessionResponse>(responses.find(response => response.status === 201)!, 201);
  assert.deepEqual(await payload(responses.find(response => response.status === 401)!, 401), { error: "invalid_google_grant" });
  const users = await db.user.findMany({ where: { username: { in: usernames } }, select: { id: true } });
  assert.deepEqual(users, [{ id: winner.user.id }]);
  assert.deepEqual(await db.googleIdentity.findMany({
    where: { projectId, subject: proof.subject }, select: { userId: true },
  }), [{ userId: winner.user.id }]);
  assert.equal(await db.userSession.count({ where: { userId: winner.user.id } }), 1);
});

test("a separate grant for an identity already enrolled cannot create a second user", async () => {
  const proof = freshProof();
  const first = await signupGrant(proof);
  const second = await signupGrant({ ...proof, authenticatedAt: proof.authenticatedAt - 1 });
  const winner = await payload<AuthSessionResponse>(await signup(first.signupGrant, "_first"), 201);
  assert.deepEqual(await payload(await signup(second.signupGrant, "_second"), 401), { error: "invalid_google_grant" });
  assert.equal(await db.user.count({ where: { username: prefix + "_second" } }), 0);
  assert.equal(await db.googleIdentity.count({ where: { projectId, subject: proof.subject, userId: winner.user.id } }), 1);
});

async function googleOnly(proof: GoogleProof, suffix: string) {
  const grant = await signupGrant(proof);
  return payload<AuthSessionResponse>(await signup(grant.signupGrant, suffix), 201);
}

function laterEvent(proof: GoogleProof, seconds: number): GoogleProof {
  return { ...proof, authenticatedAt: proof.authenticatedAt - seconds };
}

function recover(proof: GoogleProof, beforeVerify?: () => Promise<void>) {
  return request("/google/recovery", "POST", { idToken: firebaseToken(proof, beforeVerify) });
}

async function resetGrant(proof: GoogleProof) {
  return payload<{ resetGrant: string; expiresAt: string }>(await recover(proof), 200);
}

function resetWithGoogle(resetGrant: string, newPassword: string) {
  return request("/google/password-reset", "POST", { resetGrant, newPassword });
}

function confirmWithGoogle(accessToken: string, action: string, proof: GoogleProof) {
  return request("/google/confirm", "POST", { idToken: firebaseToken(proof), action }, accessToken);
}

async function actionProof(accessToken: string, action: string, proof: GoogleProof) {
  return payload<{ googleProof: string; expiresAt: string }>(await confirmWithGoogle(accessToken, action, proof), 200);
}

function unlink(accessToken: string, currentPassword: string) {
  return request("/google/link", "DELETE", { currentPassword }, accessToken);
}

function signIn(username: string, password: string) {
  return request("/login", "POST", { username, password });
}

async function linkIdentity(user: AuthSessionResponse, proof: GoogleProof) {
  const response = await request("/google/link", "POST", { idToken: firebaseToken(proof), currentPassword: password },
    user.accessToken);
  assert.equal(response.status, 204, await response.text());
}

async function registerPush(session: AuthSessionResponse) {
  const { deviceId } = await auth.authenticate(session.accessToken);
  await db.pushToken.create({ data: { userId: session.user.id, deviceId, token: randomUUID() } });
}

function grantsFor(proof: GoogleProof) {
  return db.googleAuthGrant.findMany({ where: { projectId: proof.projectId, subject: proof.subject } });
}

const newPassword = "new Google integration passphrase";
const invalidGrant = { error: "invalid_google_grant" };

test("Google recovery sets a password and revokes sessions, push registrations, codes and outstanding grants", async () => {
  const proof = freshProof();
  const pendingSignup = await signupGrant(laterEvent(proof, 1));
  const actor = await googleOnly(proof, "_setpw");
  const second = await payload<AuthSessionResponse>(await continueWith(laterEvent(proof, 2)), 200);
  await Promise.all([registerPush(actor), registerPush(second)]);
  const confirmation = await actionProof(actor.accessToken, "recovery_codes", laterEvent(proof, 3));
  const { codes } = await payload<{ codes: string[] }>(
    await request("/recovery-codes", "POST", { googleProof: confirmation.googleProof }, actor.accessToken), 200);
  const pendingProof = await actionProof(actor.accessToken, "delete_account", laterEvent(proof, 4));
  const unused = await resetGrant(laterEvent(proof, 5));
  const grant = await resetGrant(laterEvent(proof, 6));
  assert.equal(Date.parse(grant.expiresAt), (proof.authenticatedAt - 6 + 300) * 1000);
  assert.equal((await grantsFor(proof)).length, 4);
  assert.deepEqual(await payload(await resetWithGoogle(grant.resetGrant, "short"), 400), { error: "invalid_password" });
  assert.equal((await resetWithGoogle(grant.resetGrant, newPassword)).status, 204);
  assert.equal(revokedUsers.filter(id => id === actor.user.id).length, 1);
  assert.deepEqual(await grantsFor(proof), []);
  assert.equal(await db.pushToken.count({ where: { userId: actor.user.id } }), 0);
  assert.equal(await db.accountRecoveryCode.count({ where: { userId: actor.user.id } }), 0);
  for (const session of [actor, second]) {
    assert.equal((await request("/me", "GET", undefined, session.accessToken)).status, 401);
    assert.equal((await request("/refresh", "POST", { refreshToken: session.refreshToken })).status, 401);
  }
  assert.deepEqual(await payload(await request("/password-reset", "POST", {
    username: actor.user.username, code: codes[0], password,
  }), 401), { error: "invalid_recovery_credentials" });
  assert.deepEqual(await payload(await signup(pendingSignup.signupGrant, "_stale"), 401), invalidGrant);
  for (const stale of [grant.resetGrant, unused.resetGrant, pendingProof.googleProof]) {
    assert.deepEqual(await payload(await resetWithGoogle(stale, password), 401), invalidGrant);
  }
  const login = await payload<AuthSessionResponse>(await signIn(actor.user.username, newPassword), 200);
  assert.equal(login.user.id, actor.user.id);
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, login.accessToken), 200),
    { linked: true, hasPassword: true });
});

test("Google recovery rejects an unlinked identity and replaces an existing password with a single successful reset", async () => {
  const actor = await passwordUser("_resetpw");
  const proof = freshProof();
  assert.deepEqual(await payload(await recover(proof), 401), { error: "invalid_google_proof" });
  await linkIdentity(actor, proof);
  const grant = await resetGrant(laterEvent(proof, 1));
  assert.deepEqual(await payload(await recover(laterEvent(proof, 1)), 401), { error: "invalid_google_proof" });
  const resets = await Promise.all([resetWithGoogle(grant.resetGrant, newPassword), resetWithGoogle(grant.resetGrant, newPassword)]);
  assert.deepEqual(resets.map(response => response.status).sort(), [204, 401]);
  assert.deepEqual(await payload(resets.find(response => response.status === 401)!, 401), invalidGrant);
  assert.deepEqual(await payload(await signIn(actor.user.username, password), 401), { error: "invalid_credentials" });
  assert.equal((await payload<AuthSessionResponse>(await signIn(actor.user.username, newPassword), 200)).user.id, actor.user.id);
});

test("Google confirmation binds the verified identity, current Chatapp session and action", async () => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_scope");
  const otherSession = await payload<AuthSessionResponse>(await continueWith(laterEvent(proof, 1)), 200);
  const differentIdentity = freshProof();
  const differentAccount = await googleOnly(differentIdentity, "_scopealt");
  assert.deepEqual(await payload(await confirmWithGoogle(actor.accessToken, "recovery_codes", differentIdentity), 401),
    { error: "invalid_google_proof" });
  assert.deepEqual(await payload(await confirmWithGoogle(actor.accessToken, "password_reset", laterEvent(proof, 2)), 400),
    { error: "invalid_request" });
  const event = laterEvent(proof, 2);
  const { googleProof, expiresAt } = await actionProof(actor.accessToken, "recovery_codes", event);
  assert.equal(Date.parse(expiresAt), (event.authenticatedAt + 300) * 1000);
  for (const session of [otherSession, differentAccount]) {
    assert.deepEqual(await payload(await request("/recovery-codes", "POST", {
      googleProof,
    }, session.accessToken), 401), invalidGrant);
  }
  assert.deepEqual(await payload(await request("/account", "DELETE", {
    googleProof, username: actor.user.username,
  }, actor.accessToken), 401), invalidGrant);
  assert.deepEqual(await payload(await confirmWithGoogle(actor.accessToken, "delete_account", event), 401),
    { error: "invalid_google_proof" });
  const { codes } = await payload<{ codes: string[] }>(
    await request("/recovery-codes", "POST", { googleProof }, actor.accessToken), 200);
  assert.equal(new Set(codes).size, 5);
  assert.deepEqual(await payload(await request("/recovery-codes", "POST", { googleProof }, actor.accessToken), 401), invalidGrant);
});

test("a recovery code adds a local password and password-confirmed unlink clears subject and account grants", async () => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_unlink");
  assert.deepEqual(await payload(await unlink(actor.accessToken, password), 401), { error: "invalid_current_password" });
  const firstConfirmation = await actionProof(actor.accessToken, "recovery_codes", laterEvent(proof, 1));
  const { codes } = await payload<{ codes: string[] }>(
    await request("/recovery-codes", "POST", { googleProof: firstConfirmation.googleProof }, actor.accessToken), 200);
  const stale = await resetGrant(laterEvent(proof, 2));
  assert.equal((await request("/password-reset", "POST", {
    username: actor.user.username, code: codes[0], password,
  })).status, 204);
  assert.deepEqual(await payload(await resetWithGoogle(stale.resetGrant, newPassword), 401), invalidGrant);
  assert.equal((await request("/me", "GET", undefined, actor.accessToken)).status, 401);
  const firstLogin = await payload<AuthSessionResponse>(await signIn(actor.user.username, password), 200);

  // Create a pending signup grant for the same subject before relinking it.
  assert.equal((await unlink(firstLogin.accessToken, password)).status, 204);
  const login = await payload<AuthSessionResponse>(await signIn(actor.user.username, password), 200);
  const pendingSignup = await signupGrant(laterEvent(proof, 3));
  await linkIdentity(login, laterEvent(proof, 4));
  const pendingReset = await resetGrant(laterEvent(proof, 5));
  await actionProof(login.accessToken, "delete_account", laterEvent(proof, 6));
  await registerPush(login);

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pendingRecovery = recover(laterEvent(proof, 7), async () => {
    entered.resolve();
    await resume.promise;
  });
  try {
    await Promise.race([entered.promise, pendingRecovery.then(response => {
      assert.fail(`Recovery returned HTTP ${response.status} before reaching the verifier`);
    })]);
    assert.equal((await unlink(login.accessToken, password)).status, 204);
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await payload(await pendingRecovery, 401), { error: "invalid_google_proof" });
  assert.equal(revokedUsers.filter(id => id === actor.user.id).length, 3);
  assert.equal((await request("/me", "GET", undefined, login.accessToken)).status, 401);
  assert.equal(await db.pushToken.count({ where: { userId: actor.user.id } }), 0);
  assert.deepEqual(await grantsFor(proof), []);
  assert.deepEqual(await payload(await resetWithGoogle(pendingReset.resetGrant, newPassword), 401), invalidGrant);
  assert.deepEqual(await payload(await signup(pendingSignup.signupGrant, "_stale2"), 401), invalidGrant);
  const local = await payload<AuthSessionResponse>(await signIn(actor.user.username, password), 200);
  assert.deepEqual(await payload(await request("/google/link", "GET", undefined, local.accessToken), 200),
    { linked: false, hasPassword: true });
});

test("account deletion still needs the username and removes the Google identity and pending grants atomically", async () => {
  const proof = freshProof();
  const pendingSignup = await signupGrant(laterEvent(proof, 1));
  const actor = await googleOnly(proof, "_delete");
  const grant = await resetGrant(laterEvent(proof, 2));
  const { googleProof } = await actionProof(actor.accessToken, "delete_account", laterEvent(proof, 3));
  const remove = (username: string) => request("/account", "DELETE", { username, googleProof }, actor.accessToken);
  assert.deepEqual(await payload(await remove("different"), 400), { error: "username_confirmation_required" });
  assert.equal((await grantsFor(proof)).length, 3);
  assert.equal((await remove(actor.user.username)).status, 204);
  deletedUsers.add(actor.user.id);
  assert.ok((await db.user.findUniqueOrThrow({ where: { id: actor.user.id } })).deletedAt);
  assert.equal(await db.googleIdentity.count({ where: { userId: actor.user.id } }), 0);
  assert.deepEqual(await grantsFor(proof), []);
  assert.equal(revokedUsers.filter(id => id === actor.user.id).length, 1);
  assert.equal((await request("/me", "GET", undefined, actor.accessToken)).status, 401);
  assert.deepEqual(await payload(await resetWithGoogle(grant.resetGrant, password), 401), invalidGrant);
  assert.deepEqual(await payload(await signup(pendingSignup.signupGrant, "_stale3"), 401), invalidGrant);
  const recreated = await googleOnly(laterEvent(proof, 4), "_recreated");
  assert.notEqual(recreated.user.id, actor.user.id);
});

async function waitForLockWaiters(blockerPid: number, expected: number) {
  const deadline = performance.now() + 3_000;
  do {
    const [{ count }] = await db.$queryRaw<Array<{ count: number }>>`
      WITH RECURSIVE blocked(pid) AS (
        SELECT ${blockerPid}::integer
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
      )
      SELECT (count(*) - 1)::integer AS count FROM blocked`;
    if (count >= expected) return;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${expected} lock waiters`);
}

async function waitForDatabaseExpiry(expiresAt: Date) {
  // PostgreSQL runs in a separate VM or process. Allow its clock to reach the
  // asserted boundary even if the host and database receive different CPU time.
  const deadline = performance.now() + 8_000;
  let databaseTime: bigint;
  do {
    [{ databaseTime }] = await db.$queryRaw<Array<{ databaseTime: bigint }>>`
      SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "databaseTime"`;
    if (databaseTime >= expiresAt.getTime()) return;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`PostgreSQL clock ${databaseTime} did not reach the Google expiry ${expiresAt.getTime()}`);
}

test("Google replay-claim and signup-grant contention return a retryable response without spending the proof", async () => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_blocked_claim");
  const replay = laterEvent(proof, 1);
  const eventHash = createHash("sha256").update(JSON.stringify([
    replay.projectId, replay.subject, replay.firebaseUid, replay.authenticatedAt,
  ])).digest("hex");
  const grant = await signupGrant();
  const grantHash = createHash("sha256").update(grant.signupGrant).digest("hex");
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const blocker = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`INSERT INTO google_auth_events (event_hash, expires_at)
      VALUES (${eventHash}::char(64), clock_timestamp() + interval '3 minutes') RETURNING pg_backend_pid() AS pid`;
    await tx.$queryRaw`SELECT grant_hash FROM google_auth_grants WHERE grant_hash = ${grantHash}::char(64) FOR UPDATE`;
    locked.resolve(pid);
    await release.promise;
    // Model a conflicting, uncommitted replay marker that is discarded by its writer.
    await tx.googleAuthEvent.delete({ where: { eventHash } });
  }, { timeout: 12_000 });

  const pid = await Promise.race([locked.promise, blocker.then(() => assert.fail("Expected the database blocker"))]);
  const responses = Promise.all([continueWith(replay), signup(grant.signupGrant, "_blocked_signup")]);
  let finishedWhileLocked: boolean;
  try {
    await waitForLockWaiters(pid, 2);
    // PostgreSQL and Node measure time in different runtimes. The watchdog only releases the fixture lock on failure.
    finishedWhileLocked = await Promise.race([responses.then(() => true), delay(9_000, false, { ref: false })]);
  } finally {
    release.resolve();
    await blocker;
  }
  const attempts = await responses;
  assert.deepEqual(attempts.map(response => response.status), [503, 503],
    `Prisma error codes in fixture: ${unexpectedGoogleErrors.join(", ")}`);
  assert.ok(finishedWhileLocked, "Expected the requests to finish before the held locks were released");
  for (const response of attempts) assert.deepEqual(await payload(response, 503), { error: "auth_temporarily_unavailable" });
  assert.equal(await db.userSession.count({ where: { userId: actor.user.id } }), 1);
  await payload<AuthSessionResponse>(await continueWith(replay), 200);
  await payload<AuthSessionResponse>(await signup(grant.signupGrant, "_blocked_signup"), 201);
});

async function queueAccountMutationBeforeDeletion(actor: AuthSessionResponse, mutate: () => Promise<Response>) {
  deletedUsers.add(actor.user.id);
  const remove = () => request("/account", "DELETE", { username: actor.user.username, password }, actor.accessToken);
  const locked = Promise.withResolvers<number>();
  const resume = Promise.withResolvers<void>();
  const blocker = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
      SELECT pg_backend_pid() AS pid FROM users WHERE id = ${actor.user.id}::uuid FOR UPDATE`;
    locked.resolve(pid);
    await resume.promise;
  }, { timeout: 10_000 });

  let pendingMutation: Promise<Response>;
  let pendingDeletion: Promise<Response>;
  try {
    const pid = await Promise.race([locked.promise, blocker.then(() => assert.fail("Account lock released early"))]);
    pendingMutation = mutate();
    await waitForLockWaiters(pid, 1);
    pendingDeletion = remove();
    await waitForLockWaiters(pid, 2);
  } finally {
    resume.resolve();
    await blocker;
  }

  const [mutation, deletion] = await Promise.all([pendingMutation, pendingDeletion]);
  return { mutation, deletion, remove };
}

test("deletion clears a recovery grant issued while its serializable transaction waits for the account", async () => {
  const proof = freshProof();
  const actor = await passwordUser("_delete_race");
  await linkIdentity(actor, proof);
  const { mutation, deletion, remove } = await queueAccountMutationBeforeDeletion(actor, () => recover(laterEvent(proof, 1)));
  const grant = await payload<{ resetGrant: string }>(mutation, 200);
  assert.deepEqual(await payload(deletion, 409), { error: "account_changed_retry" });
  assert.equal((await remove()).status, 204);
  assert.equal(await db.googleIdentity.count({ where: { userId: actor.user.id } }), 0);
  assert.deepEqual(await grantsFor(proof), []);
  assert.deepEqual(await payload(await resetWithGoogle(grant.resetGrant, newPassword), 401), invalidGrant);
});

for (const provider of ["Google", "password"] as const) {
  test(`deletion clears the device and session from a concurrent ${provider} sign-in`, async () => {
    const proof = freshProof();
    const actor = await passwordUser("_delete_login");
    if (provider === "Google") await linkIdentity(actor, proof);
    const { mutation, deletion, remove } = await queueAccountMutationBeforeDeletion(actor, () =>
      provider === "Google" ? continueWith(laterEvent(proof, 1)) : signIn(actor.user.username, password));
    const signedIn = await payload<AuthSessionResponse>(mutation, 200);
    assert.equal(signedIn.user.id, actor.user.id);
    assert.deepEqual(await payload(deletion, 409), { error: "account_changed_retry" });
    assert.equal(await db.userDevice.count({ where: { userId: actor.user.id } }), 2);
    assert.equal((await remove()).status, 204);
    assert.equal(await db.userDevice.count({ where: { userId: actor.user.id } }), 0);
    assert.equal(await db.userSession.count({ where: { userId: actor.user.id } }), 0);
    assert.equal((await request("/me", "GET", undefined, signedIn.accessToken)).status, 401);
  });
}

test("deletion clears the first recovery codes generated by a concurrent password confirmation", async () => {
  const actor = await passwordUser("_delete_codes");
  const { mutation, deletion, remove } = await queueAccountMutationBeforeDeletion(actor, () =>
    request("/recovery-codes", "POST", { password }, actor.accessToken));
  const { codes } = await payload<{ codes: string[] }>(mutation, 200);
  assert.equal(codes.length, 5);
  assert.deepEqual(await payload(deletion, 409), { error: "account_changed_retry" });
  assert.equal(await db.accountRecoveryCode.count({ where: { userId: actor.user.id } }), 5);
  assert.equal((await remove()).status, 204);
  assert.equal(await db.accountRecoveryCode.count({ where: { userId: actor.user.id } }), 0);
});

test("linked sign-in rejects a proof after database cleanup even when the app clock lags", async t => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_cleaned_event");
  const [{ seconds }] = await db.$queryRaw<Array<{ seconds: number }>>`
    SELECT floor(extract(epoch FROM clock_timestamp()))::integer AS seconds`;
  const usedProof = { ...proof, authenticatedAt: seconds - 310 };
  const expiresAt = new Date((seconds - 10) * 1000);
  const eventHash = createHash("sha256").update(JSON.stringify([
    usedProof.projectId, usedProof.subject, usedProof.firebaseUid, usedProof.authenticatedAt,
  ])).digest("hex");
  await db.googleAuthEvent.create({ data: { eventHash, expiresAt } });
  const cleanup = createGoogleAuthCleanup(db, () => {});
  t.after(cleanup.close);
  await cleanup.sweep();
  assert.equal(await db.googleAuthEvent.count({ where: { eventHash } }), 0);

  t.mock.timers.enable({ apis: ["Date"], now: expiresAt.getTime() - 100 });
  const response = await continueWith(usedProof);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_google_proof" });
  assert.equal(await db.googleAuthEvent.count({ where: { eventHash } }), 0);
  assert.equal(await db.userSession.count({ where: { userId: actor.user.id } }), 1);
});

test("linked sign-in rejects a proof that expires while its replay claim waits on PostgreSQL", async t => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_held_event");
  const [{ seconds }] = await db.$queryRaw<Array<{ seconds: number }>>`
    SELECT floor(extract(epoch FROM clock_timestamp()))::integer AS seconds`;
  const usedProof = { ...proof, authenticatedAt: seconds - 297 };
  const expiresAt = new Date((seconds + 3) * 1000);
  await payload<AuthSessionResponse>(await continueWith(usedProof), 200);
  const eventHash = createHash("sha256").update(JSON.stringify([
    usedProof.projectId, usedProof.subject, usedProof.firebaseUid, usedProof.authenticatedAt,
  ])).digest("hex");

  const locked = Promise.withResolvers<number>();
  const resume = Promise.withResolvers<void>();
  const blocker = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
      DELETE FROM google_auth_events WHERE event_hash = ${eventHash} RETURNING pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await resume.promise;
  }, { timeout: 10_000 });

  let pending: Promise<Response>;
  try {
    const pid = await Promise.race([locked.promise, blocker.then(() => assert.fail("Event lock released early"))]);
    pending = continueWith(usedProof);
    await waitForLockWaiters(pid, 1);
    t.mock.timers.enable({ apis: ["Date"], now: expiresAt.getTime() - 100 });
    await waitForDatabaseExpiry(expiresAt);
  } finally {
    resume.resolve();
    await blocker;
  }

  assert.deepEqual(await payload(await pending, 401), { error: "invalid_google_proof" });
  assert.equal(await db.googleAuthEvent.count({ where: { eventHash } }), 0);
  assert.equal(await db.userSession.count({ where: { userId: actor.user.id } }), 2);
});

test("signup rejects a grant that expires while its deletion waits even when the app clock lags", async t => {
  const proof = freshProof();
  const { signupGrant: token } = await signupGrant(proof);
  const grantHash = createHash("sha256").update(token).digest("hex");
  const [{ expiresAt }] = await db.$queryRaw<Array<{ expiresAt: Date }>>`
    UPDATE google_auth_grants SET expires_at = clock_timestamp() + INTERVAL '2.5 seconds'
    WHERE grant_hash = ${grantHash} RETURNING expires_at AS "expiresAt"`;
  const locked = Promise.withResolvers<number>();
  const resume = Promise.withResolvers<void>();
  const blocker = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
      SELECT pg_backend_pid() AS pid FROM google_auth_grants WHERE grant_hash = ${grantHash} FOR UPDATE`;
    locked.resolve(pid);
    await resume.promise;
  }, { timeout: 10_000 });

  let pending: Promise<Response>;
  try {
    const pid = await Promise.race([locked.promise, blocker.then(() => assert.fail("Signup grant lock released early"))]);
    pending = signup(token, "_expired_signup");
    await waitForLockWaiters(pid, 1);
    t.mock.timers.enable({ apis: ["Date"], now: expiresAt.getTime() - 100 });
    await waitForDatabaseExpiry(expiresAt);
  } finally {
    resume.resolve();
    await blocker;
  }

  assert.deepEqual(await payload(await pending, 401), invalidGrant);
  assert.equal(await db.user.count({ where: { username: prefix + "_expired_signup" } }), 0);
  assert.equal(await db.googleIdentity.count({ where: { projectId, subject: proof.subject } }), 0);
  assert.equal(await db.googleAuthGrant.count({ where: { grantHash } }), 1);
});

test("a Google action grant that expires while its deletion waits also fails with a lagging app clock", async t => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_grant_expiry");
  const { googleProof } = await actionProof(actor.accessToken, "recovery_codes", laterEvent(proof, 1));
  const grantHash = createHash("sha256").update(googleProof).digest("hex");
  const [{ expiresAt }] = await db.$queryRaw<Array<{ expiresAt: Date }>>`
    UPDATE google_auth_grants SET expires_at = clock_timestamp() + INTERVAL '1.5 seconds'
    WHERE grant_hash = ${grantHash} RETURNING expires_at AS "expiresAt"`;
  const locked = Promise.withResolvers<number>();
  const resume = Promise.withResolvers<void>();
  const blocker = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
      SELECT pg_backend_pid() AS pid FROM google_auth_grants WHERE grant_hash = ${grantHash} FOR UPDATE`;
    locked.resolve(pid);
    await resume.promise;
  }, { timeout: 10_000 });
  let pending: Promise<Response>;
  try {
    const pid = await Promise.race([locked.promise, blocker.then(() => assert.fail("Grant lock released early"))]);
    pending = request("/recovery-codes", "POST", { googleProof }, actor.accessToken);
    await waitForLockWaiters(pid, 1);
    t.mock.timers.enable({ apis: ["Date"], now: expiresAt.getTime() - 100 });
    await waitForDatabaseExpiry(expiresAt);
    assert.ok(Date.now() < expiresAt.getTime());
  } finally {
    resume.resolve();
    await blocker;
  }
  const response = await pending;
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), invalidGrant);
  assert.equal(await db.accountRecoveryCode.count({ where: { userId: actor.user.id } }), 0);
});

test("password changes and password-confirmed deletion clear pending Google grants", async () => {
  const proof = freshProof();
  const actor = await passwordUser("_local");
  await linkIdentity(actor, proof);
  const grant = await resetGrant(laterEvent(proof, 1));
  assert.equal((await request("/password", "POST", { currentPassword: password, newPassword }, actor.accessToken)).status, 204);
  assert.deepEqual(await payload(await resetWithGoogle(grant.resetGrant, password), 401), invalidGrant);
  const login = await payload<AuthSessionResponse>(await signIn(actor.user.username, newPassword), 200);
  const newer = await resetGrant(laterEvent(proof, 2));
  assert.equal((await request("/account", "DELETE", {
    username: actor.user.username, password: newPassword,
  }, login.accessToken)).status, 204);
  deletedUsers.add(actor.user.id);
  assert.deepEqual(await grantsFor(proof), []);
  assert.deepEqual(await payload(await resetWithGoogle(newer.resetGrant, password), 401), invalidGrant);
});

test("existing-accounts mode supports Google recovery and confirmation, while disabled auth rejects issued proofs", async () => {
  const proof = freshProof();
  const actor = await googleOnly(proof, "_modes");
  const confirmation = await actionProof(actor.accessToken, "recovery_codes", laterEvent(proof, 1));
  const confirmBody = { googleProof: confirmation.googleProof };
  assert.deepEqual(await payload(await request("/recovery-codes", "POST", confirmBody, actor.accessToken, "/password-only"), 401),
    invalidGrant);
  assert.deepEqual(await payload(await request("/recovery-codes", "POST", confirmBody, actor.accessToken, "/disabled"), 404),
    { error: "not_found" });
  assert.equal((await request("/recovery-codes", "POST", confirmBody, actor.accessToken, "/existing")).status, 200);

  const { googleProof } = await payload<{ googleProof: string }>(await request("/google/confirm", "POST", {
    action: "delete_account", idToken: firebaseToken(laterEvent(proof, 2)),
  }, actor.accessToken, "/existing"), 200);
  assert.deepEqual(await payload(await request("/account", "DELETE", {
    username: actor.user.username, googleProof,
  }, actor.accessToken, "/disabled"), 404), { error: "not_found" });
  const { resetGrant } = await payload<{ resetGrant: string }>(await request("/google/recovery", "POST", {
    idToken: firebaseToken(laterEvent(proof, 3)),
  }, undefined, "/existing"), 200);
  assert.equal((await request("/google/password-reset", "POST", { resetGrant, newPassword }, undefined, "/existing")).status, 204);
  assert.equal((await signIn(actor.user.username, newPassword)).status, 200);
});

function sourceIp() {
  return `fd00:${randomUUID().replaceAll("-", "").slice(0, 28).match(/.{4}/g)!.join(":")}`;
}

test("the disabled runtime keeps password sign-in and existing sessions available", async () => {
  const actor = await passwordUser("_rt_disabled");
  const source = sourceIp();
  let calls = 0;
  const idToken = firebaseToken(freshProof(), async () => { calls++; });
  assert.deepEqual(await payload(await request("/google/continue", "POST", { idToken }, undefined, "/runtime-disabled", source), 404),
    { error: "not_found" });
  assert.deepEqual(await payload(await request("/me", "GET", undefined, actor.accessToken, "/runtime-disabled"), 200), actor.user);
  assert.equal((await request("/login", "POST", { username: actor.user.username, password }, undefined, "/runtime-disabled", source)).status, 200);
  assert.equal(calls, 0);
});

test("the existing runtime admits linked sign-in and recovery while freezing enrollment", async () => {
  const proof = freshProof(undefined, 10);
  const actor = await googleOnly(proof, "_rt_existing");
  const legacy = await passwordUser("_mode_legacy");
  const enrollment = await signupGrant();
  const source = sourceIp();
  const path = "/runtime-existing";
  const linked = await payload<AuthSessionResponse>(await request("/google/continue", "POST", {
    idToken: firebaseToken(laterEvent(proof, 1)),
  }, undefined, path, source), 200);
  assert.equal(linked.user.id, actor.user.id);
  const recovered = await payload<{ resetGrant: string }>(await request("/google/recovery", "POST", {
    idToken: firebaseToken(laterEvent(proof, 2)),
  }, undefined, path, source), 200);
  const enrollmentClosed = { error: "google_enrollment_unavailable" };
  assert.deepEqual(await payload(await request("/google/continue", "POST", { idToken: firebaseToken(freshProof()) },
    undefined, path, source), 403), enrollmentClosed);
  assert.deepEqual(await payload(await request("/google/signup", "POST", { signupGrant: enrollment.signupGrant, username: prefix + "_closed" },
    undefined, path, source), 403), enrollmentClosed);
  let calls = 0;
  assert.deepEqual(await payload(await request("/google/link", "POST", {
    idToken: firebaseToken(freshProof(), async () => { calls++; }), currentPassword: password,
  }, legacy.accessToken, path, source), 403), enrollmentClosed);
  assert.equal(calls, 0);
  assert.equal((await request("/google/password-reset", "POST", { resetGrant: recovered.resetGrant, newPassword },
    undefined, path, source)).status, 204);
  assert.equal((await signIn(actor.user.username, newPassword)).status, 200);
});

test("the Google provider outage returns a generic recoverable status alongside working password and session auth", async () => {
  const actor = await passwordUser("_outage");
  const source = sourceIp();
  const deployment = "/runtime-enabled";
  const unavailable = createGoogleVerifier(projectId, {
    async verifyIdToken() { throw new Error("Provider response may include sensitive data"); },
  });
  const idToken = firebaseToken(freshProof(), async () => { await unavailable.verify("provider-test"); });
  assert.deepEqual(await payload(await request("/google/continue", "POST", { idToken }, undefined, deployment, source), 503),
    { error: "auth_temporarily_unavailable" });
  assert.deepEqual(await payload(await request("/me", "GET", undefined, actor.accessToken, deployment), 200), actor.user);
  assert.equal((await request("/login", "POST", { username: actor.user.username, password }, undefined, deployment, source)).status, 200);
});

test("the Google source budget stops the 31st request before provider, session, or reset-grant lookups", async () => {
  const source = sourceIp();
  const deployment = "/runtime-enabled";
  let verificationCalls = 0;
  const idToken = firebaseToken(freshProof(), async () => {
    verificationCalls++;
    throw new HttpError(401, "invalid_google_proof");
  });
  for (let index = 0; index < 30; index++) {
    await payload(await request("/google/continue", "POST", { idToken }, undefined, deployment, source), 401);
  }
  const limited = await request("/google/continue", "POST", { idToken }, undefined, deployment, source);
  assert.match(limited.headers.get("Retry-After") ?? "", /^\d+$/);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0 && Number(limited.headers.get("Retry-After")) <= 900);
  assert.deepEqual(await payload(limited, 429), { error: "auth_rate_limited" });
  assert.equal(verificationCalls, 30);
  await payload(await request("/google/confirm", "POST", {}, undefined, deployment, source), 429);
  const before = resetCalls;
  await payload(await request("/google/password-reset", "POST", { resetGrant: "x".repeat(43), newPassword },
    undefined, deployment, source), 429);
  assert.equal(resetCalls, before);
  await payload(await request("/google/continue", "POST", { idToken }, undefined, deployment, sourceIp()), 401);
  assert.equal(verificationCalls, 31);
});

test("Google account changes reuse the existing protected budget after identifying the account", async () => {
  const actor = await passwordUser("_account_budget");
  const proof = freshProof(undefined, 10);
  await linkIdentity(actor, proof);
  const pendingReset = await resetGrant(laterEvent(proof, 1));
  const deployment = "/runtime-enabled";
  const source = sourceIp();
  for (let index = 0; index < 10; index++) {
    assert.equal((await request("/recovery-codes", "POST", { password: "incorrect passphrase" },
      actor.accessToken, deployment, source)).status, 401);
  }
  let proofVerifications = 0;
  const idToken = firebaseToken(laterEvent(proof, 2), async () => { proofVerifications++; });
  await payload(await request("/google/confirm", "POST", { action: "recovery_codes", idToken },
    actor.accessToken, deployment, sourceIp()), 429);
  await payload(await request("/google/link", "POST", { currentPassword: password, idToken },
    actor.accessToken, deployment, source), 429);
  await payload(await request("/google/link", "DELETE", { currentPassword: password },
    actor.accessToken, deployment, source), 429);
  assert.equal(proofVerifications, 0);
  await payload(await request("/google/recovery", "POST", { idToken }, undefined, deployment, source), 429);
  assert.equal(proofVerifications, 1);
  await payload(await request("/google/password-reset", "POST", { resetGrant: pendingReset.resetGrant, newPassword },
    undefined, deployment, source), 429);
  assert.equal((await resetWithGoogle(pendingReset.resetGrant, newPassword)).status, 204);
});

test("Google cleanup bounds each PostgreSQL sweep and preserves live grants and replay markers", async t => {
  const digests = Array.from({ length: 106 }, () => createHash("sha256").update(randomUUID()).digest("hex"));
  const old = new Date("2000-01-01T00:00:00Z");
  const future = new Date(Date.now() + 300_000);
  const batches = digests.map((digest, index) => ({ digest, expiresAt: index < 105 ? old : future }));
  const events = { eventHash: { in: digests } };
  t.after(async () => {
    await db.googleAuthGrant.deleteMany({ where: { grantHash: { in: digests } } });
    await db.googleAuthEvent.deleteMany({ where: events });
  });
  await db.googleAuthGrant.createMany({ data: batches.map(({ digest, expiresAt }) => ({
    grantHash: digest, expiresAt, projectId, subject: digest, purpose: "signup", platform: "web", deviceName: "Test browser",
  })) });
  await db.googleAuthEvent.createMany({ data: batches.map(({ digest, expiresAt }) => ({ eventHash: digest, expiresAt })) });
  const cleanup = createGoogleAuthCleanup(db, () => {});
  t.after(cleanup.close);
  await Promise.all([cleanup.sweep(), cleanup.sweep()]);
  assert.equal(await db.googleAuthGrant.count({ where: { grantHash: { in: digests } } }), 6);
  assert.equal(await db.googleAuthEvent.count({ where: events }), 6);
  await cleanup.sweep();
  assert.ok(await db.googleAuthGrant.findUnique({ where: { grantHash: digests.at(-1) } }));
  assert.ok(await db.googleAuthEvent.findUnique({ where: { eventHash: digests.at(-1) } }));
  assert.equal(await db.googleAuthGrant.count({ where: { grantHash: { in: digests } } }), 1);
  assert.equal(await db.googleAuthEvent.count({ where: events }), 1);
});
