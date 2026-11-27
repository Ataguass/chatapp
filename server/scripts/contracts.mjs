import ts from "typescript";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const shared = new URL("../../packages/shared-types/index.d.ts", import.meta.url);
const source = ts.createSourceFile("contracts.ts", readFileSync(shared, "utf8"), ts.ScriptTarget.Latest, true);
const declarations = new Map(source.statements.filter(ts.isTypeAliasDeclaration).map(node => [node.name.text, node]));
const ref = name => ({ $ref: "#/components/schemas/" + name });
const str = { type: "string" };
const uid = { type: "string", format: "uuid" };
const integer = { type: "integer" };
const flag = { type: "boolean" };
const nothing = { type: "null" };
const list = items => ({ type: "array", items });
const nullable = item => ({ anyOf: [item, nothing] });
const choice = (...values) => ({ enum: values });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const page = (key, item) => object({ [key]: list(item), nextCursor: nullable(str) });

function literal(node) {
  if (ts.isStringLiteral(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  throw new Error("Unsupported shared type literal " + node.getText(source));
}

function schema(node) {
  if (node.kind === ts.SyntaxKind.StringKeyword) return str;
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return flag;
  if (node.kind === ts.SyntaxKind.NumberKeyword) return { type: "number" };
  if (ts.isLiteralTypeNode(node)) return { const: literal(node.literal) };
  if (ts.isArrayTypeNode(node)) return list(schema(node.elementType));
  if (ts.isUnionTypeNode(node)) return { anyOf: node.types.map(schema) };
  if (ts.isIntersectionTypeNode(node)) return { allOf: node.types.map(schema) };
  if (ts.isTypeLiteralNode(node)) return object(Object.fromEntries(node.members.map(member => [
    member.name.getText(source), schema(member.type),
  ])), node.members.filter(member => !member.questionToken).map(member => member.name.getText(source)));
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText(source);
    if (name === "Pick") {
      const [base, selection] = node.typeArguments;
      const members = ts.isUnionTypeNode(selection) ? selection.types : [selection];
      const original = schema(declarations.get(base.getText(source)).type);
      const keys = members.map(member => literal(member.literal));
      return object(Object.fromEntries(keys.map(key => [key, original.properties[key]])),
        keys.filter(key => original.required.includes(key)));
    }
    if (!node.typeArguments && declarations.has(name)) return ref(name);
  }
  throw new Error("Unsupported shared type " + node.getText(source));
}

const schemas = Object.fromEntries([...declarations].filter(([, node]) => !node.typeParameters)
  .map(([name, node]) => [name, schema(node.type)]));
const device = { platform: ref("DevicePlatform"), deviceName: str, installationId: { ...uid, description: "Random UUID v4 persisted per app installation." } };
const credentials = object({ username: str, password: { ...str, writeOnly: true }, ...device }, ["username", "password"]);
const confirmation = extras => ({ oneOf: ["password", "googleProof"].map(key => object({ ...extras, [key]: str })) });
const messageId = object({ messageId: uid });
const conversationId = object({ conversationId: uid });
const messageSource = object({ clientMessageId: uid, content: { ...str, maxLength: 4000 }, replyToMessageId: nullable(uid) }, ["clientMessageId", "content"]);
const policy = object({ category: choice("image", "video", "audio", "document"), enabled: flag, maxBytes: integer, contentTypes: list(str) });
const member = object({ user: ref("PublicUser"), role: choice("owner", "admin", "member"), joinedAt: str });
const invite = object({ id: uid, createdAt: str, expiresAt: str, maxUses: integer, useCount: integer, revokedAt: nullable(str) },
  ["id", "createdAt", "expiresAt", "maxUses", "useCount"]);
const reportStatus = choice("pending", "resolved", "dismissed");
const reportCategory = choice("spam", "harassment", "inappropriate", "other");
const report = object({ id: uid, conversationId: uid, messageId: uid, reporterId: uid, category: reportCategory, details: str,
  status: reportStatus, createdAt: str, reviewedAt: nullable(str), reviewedById: nullable(uid) }, ["id", "conversationId", "messageId", "category", "status", "createdAt"]);
const reacted = { allOf: [ref("MessageReactionEvent"), object({ changed: flag })] };
const read = { allOf: [ref("ConversationReadCursorEvent"), object({ advanced: flag })] };
const delivered = { allOf: [ref("DeliveryCursorEvent"), object({ advanced: flag })] };
const content = value => ({ "application/json": { schema: value } });
const success = (value, description = "Successful response") => ({ description, ...(value ? { content: content(value) } : {}) });
const errors = {
  InvalidInput: { description: "Invalid request or input. Inspect the error code.", content: content(ref("ApiError")) },
  Unauthorized: { description: "Missing, expired, revoked or invalid credentials.", content: content(ref("ApiError")) },
  Limited: { description: "Rate budget exceeded. Respect Retry-After when present.",
    headers: { "Retry-After": { schema: { type: "integer" } } }, content: content(ref("ApiError")) },
  Unavailable: { description: "Temporary dependency or provider failure.",
    headers: { "Retry-After": { schema: { type: "integer" } } }, content: content(ref("ApiError")) },
  OtherError: { description: "Forbidden, missing, conflicting, oversized or unsupported resources and other errors.",
    content: content(ref("ApiError")) },
};
const responseRef = name => ({ $ref: "#/components/responses/" + name });
const query = (name, value = str, required = false, description) => ({ name, in: "query", required, schema: value, ...(description ? { description } : {}) });
const header = (name, required = false, description) => ({ name, in: "header", required, schema: str, ...(description ? { description } : {}) });
const cursor = query("cursor", str, false, "Opaque value from the previous response.");
const limit = query("limit", { type: "integer", minimum: 1, maximum: 100 });
const kinds = ["image/jpeg", "image/png", "image/webp", "video/mp4", "audio/mpeg", "audio/wav", "application/pdf"];
const binary = { type: "string", format: "binary" };
const uploadHeaders = [header("X-Client-Message-Id", true, "UUID stable across retries"), header("X-File-Name", true, "URL-encoded UTF-8 filename"),
  header("X-Message-Text"), header("X-Reply-To-Message-Id"), header("Content-Length")];
const paths = {};
function route(method, path, operationId, options = {}) {
  const { params = [], body, upload, optionalBody = false, public: anonymous = false,
    ok = { 200: success(str) }, description } = options;
  const pathParams = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    in: "path", name, required: true, schema: name === "category" || name === "username" ? str : uid,
  }));
  const api = path.startsWith("/v1/");
  const responses = api ? { 400: responseRef("InvalidInput"), 401: responseRef("Unauthorized"),
    429: responseRef("Limited"), 503: responseRef("Unavailable"), default: responseRef("OtherError"), ...ok } : ok;
  (paths[path] ??= {})[method] = {
    operationId, ...(description ? { description } : {}), ...(anonymous ? { security: [] } : {}),
    ...(pathParams.length || params.length ? { parameters: [...pathParams, ...params] } : {}),
    ...(body || upload ? { requestBody: { required: !optionalBody, content: body ? content(body) :
      Object.fromEntries(upload.map(type => [type, { schema: binary }])) } } : {}),
    responses,
  };
}
const get = (path, id, value, params = [], opts = {}) => route("get", path, id, { params, ok: { 200: success(value) }, ...opts });
const write = (method, path, id, body, value, opts = {}) => route(method, path, id, {
  body, ok: { [value ? 200 : 204]: success(value) }, ...opts,
});
const created = value => ({ 201: success(value) });
const replay = value => ({ 200: success(value, "Existing operation result"), 201: success(value, "Created") });
const variants = (path, id, body, value) => write("post", path, id, body, value, { ok: replay(value) });
const flagResult = name => object({ [name]: flag });

get("/health/live", "getLiveness", ref("HealthResponse"), [], { public: true, description: "Internal backend listener." });
route("get", "/health/ready", "getReadiness", { public: true, description: "Internal backend listener.",
  ok: { 200: success(ref("HealthResponse")), 503: success(ref("HealthResponse"), "Dependency or restore status unavailable") } });
const A = "/v1/auth";
const G = A + "/google";
write("post", A+"/register", "register", { ...credentials, properties: { ...credentials.properties, displayName: str } }, null,
  { public: true, ok: created(ref("AuthSessionResponse")) });
write("post", A+"/login", "login", credentials, ref("AuthSessionResponse"), { public: true });
write("post", A+"/refresh", "refresh", object({ refreshToken: str }), ref("AuthSessionResponse"),
  { public: true, description: "One concurrent request wins token rotation. If the winning response is lost and the prior refresh token is rejected, authenticate again." });
get(A+"/me", "getCurrentAccount", ref("PublicUser"));
write("post", A+"/logout", "logout", undefined, null);
write("post", A+"/logout-all", "logoutAll", undefined, null);
write("post", A+"/password", "changePassword", object({ currentPassword: str, newPassword: str }), null);
write("post", A+"/recovery-codes", "replaceRecoveryCodes", confirmation({}), object({ codes: list(str) }));
write("post", A+"/password-reset", "resetPassword", object({ username: str, code: str, password: str }), null, { public: true });
write("delete", A+"/account", "deleteAccount", confirmation({ username: str }), null);
const optionalGoogle = { description: "Available only when server Google authentication is enabled. Enrollment operations require enabled mode." };
write("post", G+"/continue", "continueWithGoogle", object({ idToken: str, ...device }, ["idToken"]), null, { ...optionalGoogle,
  public: true, ok: { 200: success(ref("AuthSessionResponse")), 202: success(ref("GoogleSignupGrantResponse"), "Enrollment grant issued") } });
write("post", G+"/signup", "signupWithGoogle", object({ signupGrant: str, username: str, displayName: str }, ["signupGrant", "username"]),
  null, { ...optionalGoogle, public: true, ok: created(ref("AuthSessionResponse")) });
get(G+"/link", "getGoogleLink", ref("GoogleLinkStatusResponse"), [], optionalGoogle);
write("post", G+"/link", "linkGoogle", object({ currentPassword: str, idToken: str }), null, optionalGoogle);
write("delete", G+"/link", "unlinkGoogle", object({ currentPassword: str }), null, optionalGoogle);
write("post", G+"/recovery", "recoverWithGoogle", object({ idToken: str }), object({ resetGrant: str, expiresAt: str }),
  { ...optionalGoogle, public: true });
write("post", G+"/password-reset", "resetPasswordWithGoogle", object({ resetGrant: str, newPassword: str }), null,
  { ...optionalGoogle, public: true });
write("post", G+"/confirm", "confirmWithGoogle", object({ idToken: str, action: choice("recovery_codes", "delete_account") }),
  object({ googleProof: str, expiresAt: str }), optionalGoogle);

const U = "/v1/users";
get(U+"/search", "searchUsers", list(ref("PublicUser")), [query("q", str, true)]);
get(U+"/me", "getCurrentUser", ref("PublicUser"));
write("patch", U+"/me", "updateProfile", object({ displayName: str, avatarUrl: nullable(str), bio: nullable(str) }, []), ref("PublicUser"));
get(U+"/me/blocks", "listBlocks", page("users", ref("PublicUser")), [cursor]);
get(U+"/me/devices", "listDevices", list(ref("AccountDevice")));
write("delete", U+"/me/devices/{deviceId}", "revokeDevice", undefined, null);
write("post", U+"/{id}/block", "blockUser", undefined, null);
write("delete", U+"/{id}/block", "unblockUser", undefined, null);
get(U+"/{username}", "getUserByUsername", ref("PublicUser"));

const C = "/v1/conversations";
const T = C+"/{conversationId}";
get(C, "listConversations", list(ref("ConversationSummary")));
get(C+"/page", "pageConversations", ref("ConversationPage"), [cursor, limit]);
variants(C+"/direct", "openDirectConversation", { oneOf: [object({ userId: uid }), object({ username: str })] }, ref("ConversationSummary"));
write("post", C+"/groups", "createGroup", object({ title: str, userIds: list(uid) }), null, { ok: created(ref("ConversationSummary")) });
write("post", C+"/invites/redeem", "redeemGroupInvite", object({ token: str }), object({ joined: flag, conversation: ref("ConversationSummary") }));
write("post", C+"/invites/preview", "previewGroupInvite", object({ token: str }),
  object({ title: nullable(str), expiresAt: str, joined: flag, canJoin: flag }));
get(T, "getConversation", ref("ConversationSummary"));
write("patch", T, "updateGroup", object({ title: str }), ref("ConversationSummary"));
get(T+"/members", "listGroupMembers", list(member));
write("post", T+"/members", "addGroupMembers", object({ userIds: list(uid) }), object({ addedUserIds: list(uid) }));
write("delete", T+"/members/{userId}", "removeGroupMember", undefined, flagResult("removed"));
write("patch", T+"/members/{userId}/role", "setGroupMemberRole", object({ role: choice("admin", "member") }), ref("GroupMemberEvent"));
write("post", T+"/transfer-ownership", "transferGroupOwnership", object({ userId: uid }), object({ conversationId: uid, ownerId: uid }));
write("post", T+"/leave", "leaveGroup", undefined, flagResult("left"));
write("post", T+"/invites", "createGroupInvite", object({ expiresInHours: integer, maxUses: integer }, []), null, {
  optionalBody: true, ok: created({ allOf: [invite, object({ token: str, conversationId: uid })] }),
});
get(T+"/invites", "listGroupInvites", list({ allOf: [invite, object({ createdBy: uid, revokedAt: nullable(str) })] }));
write("delete", T+"/invites/{inviteId}", "revokeGroupInvite", undefined, object({ id: uid, revoked: flag }));

get(T+"/presence", "listConversationPresence", list(ref("ConversationPresence")));
get(T+"/messages", "listMessages", ref("MessagePage"), [query("before", uid), limit]);
get(T+"/sync", "syncMessages", ref("MessageSyncPage"), [query("after", str, false, "Opaque decimal revision, distinct from message position."), limit]);
get(T+"/settings", "getConversationSettings", flagResult("pushMuted"));
write("patch", T+"/settings", "setConversationSettings", flagResult("pushMuted"), flagResult("pushMuted"));
variants(T+"/messages", "sendMessage", messageSource, ref("PublicMessage"));
write("post", T+"/messages/hide", "hideMessages", object({ messageIds: list(uid) }), object({ messageIds: list(uid) }));
const M = T+"/messages/{messageId}";
variants(M+"/forward", "forwardMessage", object({ conversationId: uid, clientMessageId: uid }), ref("PublicMessage"));
write("put", M, "editMessage", object({ content: str }), ref("PublicMessage"));
write("delete", M, "deleteMessage", undefined, ref("PublicMessage"));
get(M+"/reactions", "listMessageReactions", list(ref("MessageReactionSummary")));
write("post", M+"/reactions", "addMessageReaction", object({ emoji: str }), reacted);
write("delete", M+"/reactions", "removeMessageReaction", object({ emoji: str }), reacted);
get(T+"/read-cursors", "listReadCursors", list(ref("ConversationReadCursorView")));
write("post", T+"/read", "markRead", messageId, read);
get(T+"/delivery-cursors", "listDeliveryCursors", list(ref("DeliveryCursor")));
write("post", T+"/delivered", "markDelivered", messageId, delivered);
route("post", T+"/attachments", "uploadAttachment", { params: uploadHeaders, upload: kinds, ok: replay(ref("PublicMessage")) });
function download(path, id) {
  const response = { description: "Private authenticated media bytes", content: Object.fromEntries(kinds.map(type => [type, { schema: binary }])) };
  route("get", path, id, { params: [header("Range")], ok: { 200: response, 206: response } });
  route("head", path, id+"Metadata", { params: [header("Range")], ok: { 200: success(), 206: success() } });
}
download(T+"/attachments/{attachmentId}", "downloadAttachment");
get("/v1/media/policies", "getMediaPolicies", list(policy));

const S = "/v1/stories";
variants(S, "publishStory", object({ clientId: uid, text: str }), ref("PublicStory"));
route("post", S+"/media", "uploadStory", { params: uploadHeaders.slice(0,3), upload: kinds.filter(type => /^(image|video)\//.test(type)), ok: replay(ref("PublicStory")) });
get(S+"/feed", "getStoryFeed", page("stories", ref("PublicStory")), [cursor]);
get(S+"/privacy", "getStoryPrivacy", ref("StoryPrivacy"));
write("patch", S+"/privacy", "updateStoryPrivacy", ref("StoryPrivacy"), ref("StoryPrivacy"));
get(S+"/{storyId}", "getStory", ref("PublicStory"));
download(S+"/{storyId}/media", "downloadStory");
write("post", S+"/{storyId}/views", "markStoryViewed", undefined, null);
get(S+"/{storyId}/viewers", "listStoryViewers", page("viewers", object({ user: object({ id: uid, username: str, displayName: str, avatarUrl: nullable(str) }), viewedAt: str })), [cursor]);
write("delete", S+"/{storyId}", "deleteStory", undefined, null);

const P = "/v1/push";
get(P+"/preferences", "getPushPreferences", flagResult("pushEnabled"));
write("patch", P+"/preferences", "setPushPreferences", flagResult("pushEnabled"), flagResult("pushEnabled"));
write("put", P+"/tokens/current", "registerPushToken", object({ token: str }), null);
write("delete", P+"/tokens/current", "removePushToken", undefined, null);
get("/v1/calls/ice", "getCallIce", ref("CallIceConfiguration"));
get("/v1/calls/history", "listCalls", page("calls", ref("DirectCallRecord")), [cursor]);
get("/v1/calls/{callId}", "getCall", ref("DirectCallRecord"));
const GC = "/v1/group-calls";
get(GC + "/capabilities", "getGroupCallCapabilities", ref("GroupCallCapability"));
variants(GC, "startGroupCall", object({ callId: uid, conversationId: uid, kind: ref("CallKind") }), ref("GroupCallSummary"));
get(GC + "/invitations", "listGroupCallInvitations", list(ref("GroupCallInvitation")));
get(GC + "/history", "listGroupCallHistory", page("calls", ref("GroupCallSummary")), [query("conversationId", uid, true), cursor]);
get(GC + "/{callId}", "getGroupCall", ref("GroupCallSummary"));
get(GC + "/{callId}/invitation", "getGroupCallInvitation", ref("GroupCallInvitation"));
get(GC + "/{callId}/participants", "listGroupCallParticipants", list(ref("GroupCallParticipantView")));
for (const action of ["join", "accept", "decline", "leave", "cancel", "end"]) {
  write("post", GC + "/{callId}/" + action, action + "GroupCall", undefined,
    ref(action === "join" || action === "accept" ? "GroupCallAdmission" : action === "decline" ? "GroupCallInvitation" : "GroupCallSummary"));
}
route("post", GC + "/webhook", "receiveLiveKitWebhook", { public: true,
  params: [header("Authorization", true, "LiveKit JWT signing the exact raw payload")], upload: ["application/webhook+json"],
  ok: { 204: success(undefined, "Verified and recorded") }, description: "Private provider ingress. Apply a separate source limit." });
const callView = ref("DirectCallInvitationView");
const callStart = object({ callId: uid, conversationId: uid, kind: ref("CallKind") });
variants("/v1/calls", "startDirectCall", callStart, callView);
get("/v1/calls/{callId}/invitation", "getDirectCallInvitation", callView, [],
  { description: "Fetch current state before ringing. A push notification or socket event is a hint." });
get("/v1/calls/invitations", "listIncomingCallInvitations", list(callView), [],
  { description: "Discover actionable incoming calls after reconnecting or opening the application." });
for (const action of ["accept", "decline", "cancel", "end", "resume", "connecting", "connected"]) {
  write("post", "/v1/calls/{callId}/" + action, action + "DirectCall", undefined, callView,
    { description: "Applies the authorized transition and returns the current invitation state." });
}
write("post", "/v1/reports", "reportMessage", object({ conversationId: uid, messageId: uid, category: reportCategory, details: str },
  ["conversationId", "messageId", "category"]), null, { ok: { 202: success(object({ id: uid, status: reportStatus, createdAt: str })) } });
get("/v1/admin/reports", "listReports", page("reports", report), [cursor, query("status", reportStatus)]);
write("patch", "/v1/admin/reports/{reportId}", "reviewReport", object({ status: choice("resolved", "dismissed") }), report);
get("/v1/admin/system/health", "getAdminHealth", ref("HealthResponse"), [],
  { ok: { 200: success(ref("HealthResponse")), 503: success(ref("HealthResponse")) } });
get("/v1/admin/media-policies", "getAdminMediaPolicies", list(policy));
write("patch", "/v1/admin/media-policies/{category}", "updateMediaPolicy",
  object({ enabled: flag, maxBytes: integer, contentTypes: list(str) }), policy);

const openapi = {
  openapi: "3.1.0",
  info: { title: "Chatapp API", version: "1.0.0",
    description: "Bearer-authenticated native API. Sync pages are authoritative. Realtime events and provider delivery can be delayed or duplicated." },
  security: [{ bearerAuth: [] }],
  paths,
  components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "Opaque" } }, responses: errors, schemas },
};

const ack = data => ({ oneOf: [object({ ok: { const: true }, data }), object({ ok: { const: false }, error: str })] });
const callAck = { oneOf: [object({ ok: { const: true } }), object({ ok: { const: false }, error: str })] };
const client = (payload, acknowledgement) => ({ payload, ...(acknowledgement ? { acknowledgement } : {}) });
const conversationMessage = object({ conversationId: uid, messageId: uid });
const callRef = object({ callId: uid });
const signal = object({ callId: uid, signal: ref("CallSignal") });
const clientEvents = {
  "session:authenticate": client(str, ack(nothing)),
  "conversation:join": client(conversationId, ack(conversationId)),
  "conversation:leave": client(conversationId, ack(conversationId)),
  "message:send": client(ref("MessageSendEvent"), ack(ref("MessageAckEvent"))),
  "message:edit": client(object({ conversationId: uid, messageId: uid, content: str }), ack(ref("MessageUpdatedEvent"))),
  "message:delete": client(conversationMessage, ack(object({ message: ref("PublicMessage"), changed: flag }))),
  "message:reaction": client(object({ conversationId: uid, messageId: uid, emoji: str, active: flag }), ack(reacted)),
  "conversation:read": client(conversationMessage, ack(read)),
  "typing:start": client(conversationId), "typing:stop": client(conversationId),
  "call:start": client(object({ callId: uid, conversationId: uid, kind: ref("CallKind") }), callAck),
  "call:accept": client(callRef, callAck), "call:resume": client(callRef, callAck),
  "call:end": client(callRef), "call:signal": client(signal),
};
const serverEvents = {
  "group_call:invitation": ref("GroupCallHint"), "group_call:updated": ref("GroupCallHint"), "group_call:participants": ref("GroupCallHint"),
  "conversation:created": ref("ConversationSummary"), "conversation:invalidated": conversationId,
  "conversation:read": ref("ConversationReadCursorEvent"), "conversation:delivered": ref("DeliveryCursorEvent"),
  "message:new": ref("PublicMessage"), "message:ack": ref("MessageAckEvent"), "message:updated": ref("MessageUpdatedEvent"),
  "message:deleted": ref("MessageDeletedEvent"), "message:reaction": ref("MessageReactionEvent"),
  "message:hidden": object({ conversationId: uid, messageIds: list(uid) }),
  "typing:start": ref("TypingEvent"), "typing:stop": ref("TypingEvent"), "presence:update": ref("ConversationPresence"),
  "group:member_added": ref("GroupMemberEvent"), "group:member_removed": ref("GroupMemberRemovedEvent"),
  "group:role_changed": ref("GroupMemberEvent"), "group:updated": ref("GroupConversationUpdatedEvent"),
  "call:incoming": ref("CallInvitation"), "call:accepted": callRef, "call:resumed": callRef, "call:signal": signal,
  "call:ended": object({ callId: uid, reason: { anyOf: [ref("DirectCallEndReason"), { const: "answered_elsewhere" }] } }),
};
const socketio = {
  title: "Chatapp Socket.IO v1", path: "/socket.io/", protocol: "Socket.IO v4 over Engine.IO v4",
  handshakeAuth: object({ token: str }), maximumPacketBytes: 24576,
  description: "Reauthorize with the current session token before expiry. Rejoin rooms and sync after reconnect. Consumers deduplicate by message ID and sort by decimal position.",
  clientEvents, serverEvents, $defs: schemas,
};

const outputs = {
  "openapi.json": JSON.stringify(openapi, null, 2) + "\n",
  "socketio.json": JSON.stringify(socketio, null, 2).replaceAll("#/components/schemas/", "#/$defs/") + "\n",
};
const [flagName, requested] = process.argv.slice(2);
if (flagName === "--print") process.stdout.write(outputs[requested] ?? "");
else {
  const out = new URL("../contracts/", import.meta.url);
  if (flagName !== "--check") mkdirSync(out, { recursive: true });
  for (const [name, data] of Object.entries(outputs)) {
    const path = new URL(name, out);
    if (flagName === "--check") {
      if (readFileSync(path, "utf8").replaceAll("\r\n", "\n") !== data) throw new Error(name + " needs regeneration");
    } else writeFileSync(path, data);
  }
}
