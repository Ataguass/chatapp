import { createServer } from "node:http";
import { statSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { settings } from "./config/settings.ts";
import { log as writeLog } from "./infrastructure/log.ts";
import { createAbuseLimits } from "./infrastructure/abuse-limits.ts";
import { createOperations } from "./infrastructure/operations.ts";
import { createPerformanceProfile } from "./infrastructure/performance.ts";
import { requireSeparateFirebasePrincipals } from "./infrastructure/firebase-credentials.ts";
import { openServices } from "./infrastructure/services.ts";
import { createAuthService } from "./modules/auth/service.ts";
import { createSessionCleanup } from "./modules/auth/session-cleanup.ts";
import { createAccountLifecycle } from "./modules/auth/account-lifecycle.ts";
import { createGoogleAuthCleanup } from "./modules/auth/google-cleanup.ts";
import { createGoogleAuthService } from "./modules/auth/google-service.ts";
import { createFirebaseGoogleVerifier } from "./modules/auth/google-verifier.ts";
import { createAuthThrottle } from "./modules/auth/throttle.ts";
import { createConversationService } from "./modules/conversations/service.ts";
import { createMessageService } from "./modules/messages/service.ts";
import { createAttachmentService } from "./modules/messages/attachments.ts";
import { createNotificationService } from "./modules/notifications/service.ts";
import { createPushWorker, enqueueMessagePush } from "./modules/notifications/worker.ts";
import { createUserService } from "./modules/users/service.ts";
import { createDeviceService } from "./modules/users/devices.ts";
import { createPresenceService } from "./modules/users/presence.ts";
import { createRealtimeGateway } from "./realtime/gateway.ts";
import { createMediaCleanup } from "./infrastructure/media-cleanup.ts";
import { createPrivateMedia } from "./infrastructure/private-upload.ts";
import { createStoryService } from "./modules/stories/service.ts";
import { createCallHistory } from "./modules/calls/history.ts";
import { createCallLifecycle } from "./modules/calls/lifecycle.ts";
import { createCallPushWorker, enqueueCallPush } from "./modules/calls/push.ts";
import { createGroupCallService } from "./modules/group-calls/service.ts";
import { groupCallSettings } from "./modules/group-calls/settings.ts";
import { createLiveKitProvider } from "./modules/group-calls/provider.ts";
import { createGroupCallPushWorker, enqueueGroupCallPush } from "./modules/group-calls/push.ts";
import { readIceSettings } from "./modules/calls/ice.ts";
import { createAdminService, systemAdminIds } from "./modules/admin/service.ts";

function start() {
  const config = settings(process.env);
  if (statSync(join(config.mediaStoragePath, ".restore-in-progress"), { throwIfNoEntry: false })) {
    writeLog("server.restore_pending");
    process.exitCode = 1;
    return;
  }
  const groupConfig = groupCallSettings(process.env);
  const profile = config.profileEnabled ? createPerformanceProfile() : undefined;
  const operations = createOperations(writeLog);
  const log = operations.log;
  const ice = readIceSettings(process.env);
  const adminIds = systemAdminIds(process.env.SYSTEM_ADMIN_USER_IDS);
  if (config.googleAuth.mode !== "disabled" && config.fcmDeliveryEnabled && config.fcmServiceAccountFile) {
    requireSeparateFirebasePrincipals(config.googleAuth.credentialsFile, config.fcmServiceAccountFile);
  }
  const googleVerifier = config.googleAuth.mode === "disabled" ? undefined :
    createFirebaseGoogleVerifier(config.googleAuth.projectId, config.googleAuth.credentialsFile);
  const services = openServices(config, log, profile);
  const abuse = createAbuseLimits(services.redis);
  const auth = createAuthService(services.db);
  const sessionCleanup = createSessionCleanup(services.db, log);
  const googleAuth = googleVerifier && createGoogleAuthService(services.db, googleVerifier, config.googleAuth.mode);
  const googleCleanup = googleAuth && createGoogleAuthCleanup(services.db, log);
  const notifications = createNotificationService(services.db, {
    enabled: config.fcmDeliveryEnabled,
    projectId: config.fcmProjectId,
    serviceAccountFile: config.fcmServiceAccountFile,
  }, log);
  const pushWorker = notifications.enabled ? createPushWorker(services.db, notifications.send, log) : undefined;
  const messages = createMessageService(services.db, notifications.enabled ? enqueueMessagePush : undefined, profile);
  const media = createPrivateMedia(config.mediaStoragePath, config.mediaLimits, () => services.db.mediaPolicy.findMany(), {
    ...config.mediaCapacity,
    async usageBytes(userId) {
      const [usage] = await services.db.$queryRaw<{ bytes: bigint }[]>`SELECT
        (COALESCE((SELECT SUM(size_bytes) FROM attachments WHERE uploaded_by = ${userId}::uuid), 0) +
         COALESCE((SELECT SUM(size_bytes) FROM stories WHERE user_id = ${userId}::uuid), 0))::bigint AS bytes`;
      return usage.bytes;
    },
  });
  const attachments = createAttachmentService(services.db, messages, media);
  const mediaCleanup = createMediaCleanup(services.db, config.mediaStoragePath, log, { isPending: media.isPending });
  const callHistory = createCallHistory(services.db);
  let realtime: ReturnType<typeof createRealtimeGateway> | undefined;
  const groupCalls = groupConfig.enabled ? createGroupCallService(services.db, createLiveKitProvider(groupConfig),
    groupConfig.limits, groupConfig.publicUrl, ({ kind, call, users }) => {
      if (call.conversationId) realtime?.publishGroupCall(call.conversationId, `group_call:${kind}`, call.id, users);
    }, log, notifications.enabled ? enqueueGroupCallPush : undefined) : undefined;
  const groupPush = groupCalls && notifications.enabled ? createGroupCallPushWorker(services.db, notifications.send,
    (userId, deviceId) => Boolean(realtime?.sockets.adapter.rooms.get(`device:${userId}:${deviceId}`)?.size), log) : undefined;
  const groupTimer = groupCalls ? setInterval(() => void groupCalls.sweep(), 1_000) : undefined;
  groupTimer?.unref();
  const callLifecycle = createCallLifecycle(services.db, messages, (call, previous) => realtime?.publishCall(call, previous),
    notifications.enabled ? enqueueCallPush : undefined, callHistory.recover);
  const callPushWorker = notifications.enabled ? createCallPushWorker(services.db, notifications.send,
    (userId, deviceId) => Boolean(realtime?.sockets.adapter.rooms.get(`device:${userId}:${deviceId}`)?.size), log) : undefined;
  let callMaintenance: Promise<void> | undefined;
  const sweepCalls = () => {
    callMaintenance ??= callHistory.recover().then(() => callLifecycle.sweep())
      .catch(() => log("call.maintenance_failed")).finally(() => { callMaintenance = undefined; });
  };
  const callTimer = setInterval(sweepCalls, 2000);
  callTimer.unref();
  sweepCalls();
  const presence = createPresenceService(services.db, userId => realtime?.sockets.adapter.rooms.has(`user:${userId}`) ?? false);
  const app = createApp(services.ready, log, {
    abuse,
    auth,
    googleAuth,
    authControls: {
      throttle: createAuthThrottle(services.redis),
      account: createAccountLifecycle(services.db),
      revokeSession: sessionId => { realtime?.in(`session:${sessionId}`).disconnectSockets(true); void groupCalls?.cleanupNow(); },
      revokeUserSessions: userId => { realtime?.in(`user:${userId}`).disconnectSockets(true); void groupCalls?.cleanupNow(); },
      accountRemoved: conversationIds => {
        for (const conversationId of conversationIds) realtime?.publishConversation(conversationId, "conversation:invalidated", { conversationId });
        void mediaCleanup.sweep();
        void groupCalls?.cleanupNow();
      },
    },
    users: createUserService(services.db),
    devices: createDeviceService(services.db),
    presence,
    publishDeviceRevoked: (userId, deviceId) => { realtime?.in(`device:${userId}:${deviceId}`).disconnectSockets(true); void groupCalls?.cleanupNow(); },
    publishBlock: (viewerId, targetId, conversationId) => {
      realtime?.endCallsBetween(viewerId, targetId);
      realtime?.evictConversation(conversationId);
      realtime?.emitUsers([viewerId, targetId], "conversation:invalidated", { conversationId });
      void groupCalls?.cleanupNow();
    },
    conversations: createConversationService(services.db, config.maxGroupMembers),
    messages,
    attachments,
    media,
    stories: createStoryService(services.db, media, log),
    calls: { history: callHistory, ice, lifecycle: callLifecycle },
    groupCalls: { lifecycle: groupCalls, limits: groupConfig.limits },
    admin: { service: createAdminService(services.db, messages, config.mediaLimits), ids: adminIds },
    notifications,
    publishConversationCreated: conversation => {
      if (!realtime) return;
      const participants = conversation.participants.map(user => user.id);
      realtime.subscribeUsers(participants, conversation.id, conversation);
    },
    publishReadCursor: event => realtime?.publishConversation(event.conversationId, "conversation:read", event),
    publishDeliveryCursor: event => realtime?.publishConversation(event.conversationId, "conversation:delivered", event),
    publishMessagesHidden: ({ userId, ...event }) => realtime?.emitUsers([userId], "message:hidden", event),
    publishMessageCreated: (conversationId, message) => {
      realtime?.publishConversation(conversationId, "message:new", message);
    },
    publishMessageUpdated: (conversationId, event) =>
      realtime?.publishConversation(conversationId, "message:updated", event),
    publishMessageDeleted: (conversationId, event) =>
      realtime?.publishConversation(conversationId, "message:deleted", event),
    publishMessageReaction: (conversationId, event) =>
      realtime?.publishConversation(conversationId, "message:reaction", event),
    publishGroupMemberAdded: event => {
      realtime?.subscribeUsers([event.userId], event.conversationId);
      realtime?.publishConversation(event.conversationId, "group:member_added", event, undefined, event.userId);
    },
    publishGroupMemberRemoved: event => {
      void groupCalls?.cleanupNow();
      realtime?.evictConversation(event.conversationId, event.userId);
      realtime?.publishConversation(event.conversationId, "group:member_removed", event);
      realtime?.emitUsers([event.userId], "group:member_removed", event);
    },
    publishGroupRoleChanged: event =>
      realtime?.publishConversation(event.conversationId, "group:role_changed", event),
    publishGroupUpdated: event =>
      realtime?.publishConversation(event.conversation.id, "group:updated", event),
  }, config.trustedProxyIps);
  const server = createServer(app);
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  const gateway = createRealtimeGateway(server, { auth, messages, presence, callLifecycle, abuse, profile,
    trustedProxyIps: config.trustedProxyIps }, config.socketAllowedOrigins, log);
  realtime = gateway;
  const ops = config.opsPort ? operations.listen(config.opsPort, {
    ready: services.ready, dependencyStatus: services.dependencyStatus,
    sockets: () => ({ authenticated: gateway.sockets.sockets.size, transport: gateway.engine.clientsCount }),
    db: services.db, mediaPath: config.mediaStoragePath, diskReserve: config.mediaCapacity.reserveBytes,
    backupSuccessFile: config.backupSuccessFile, profile,
  }) : undefined;
  let stopping = false;
  function stop(reason: string, exitCode = 0) {
    if (stopping) return;
    stopping = true;
    services.drain();
    clearInterval(callTimer);
    if (groupTimer) clearInterval(groupTimer);
    profile?.close();
    ops?.close();
    log("server.stopping", { reason });
    const hardDeadline = setTimeout(() => process.exit(1), 10000);
    gateway.close(async () => {
      try {
        await Promise.all([mediaCleanup.close(), sessionCleanup.close(), googleCleanup?.close(), pushWorker?.close(),
          callPushWorker?.close(), callMaintenance, groupPush?.close(), groupCalls?.close()]);
        await services.close();
        process.exitCode = exitCode;
      } catch {
        process.exitCode = 1;
      } finally {
        clearTimeout(hardDeadline);
      }
    });
  }
  server.on("error", () => stop("http_error", 1));
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
  server.listen(config.port, config.host, () => log("server.started", { port: config.port }));
}

try {
  start();
} catch {
  writeLog("server.start_failed");
  process.exitCode = 1;
}
