import { AccessToken, ParticipantInfo_State, RoomServiceClient, ServerError, TrackSource, WebhookReceiver } from "livekit-server-sdk";
import { HttpError } from "../auth/service.ts";

export type ProviderParticipant = { identity: string; microphone: boolean; camera: boolean; screenShare: boolean };
export type GroupCallProvider = {
  createRoom(name: string, limit: number, idleSeconds: number, reconnectSeconds: number): Promise<void>;
  deleteRoom(name: string): Promise<void>;
  participants(name: string): Promise<ProviderParticipant[] | null>;
  removeParticipant(name: string, identity: string): Promise<void>;
  token(room: string, identity: string, kind: "voice" | "video", screenShare: boolean, ttlSeconds: number): Promise<string>;
  webhook(body: string, authorization: string): Promise<{ id: string; room: string; kind: string }>;
};

export function createLiveKitProvider(settings: { internalUrl: string; apiKey: string; apiSecret: string }): GroupCallProvider {
  const rooms = new RoomServiceClient(settings.internalUrl, settings.apiKey, settings.apiSecret, { requestTimeout: 3, failover: false });
  const receiver = new WebhookReceiver(settings.apiKey, settings.apiSecret);
  const missing = (error: unknown) => error instanceof ServerError && error.status === 404 && error.code === "not_found";
  const unavailable = () => new HttpError(503, "group_call_provider_unavailable");
  async function remove(work: () => Promise<unknown>) {
    try { await work(); } catch (error) { if (!missing(error)) throw unavailable(); }
  }
  return {
    async createRoom(name, maxParticipants, emptyTimeout, departureTimeout) {
      try { await rooms.createRoom({ name, maxParticipants, emptyTimeout, departureTimeout }); }
      catch { throw unavailable(); }
    },
    deleteRoom: name => remove(() => rooms.deleteRoom(name)),
    removeParticipant: (name, identity) => remove(() => rooms.removeParticipant(name, identity)),
    async participants(name) {
      try {
        const members = await rooms.listParticipants(name);
        if (!members.length && !(await rooms.listRooms([name])).some(room => room.name === name)) return null;
        return members.filter(member => member.state === ParticipantInfo_State.ACTIVE).map(member => {
          const has = (source: TrackSource) => member.tracks.some(track => track.source === source && !track.muted);
          return { identity: member.identity, microphone: has(TrackSource.MICROPHONE), camera: has(TrackSource.CAMERA),
            screenShare: has(TrackSource.SCREEN_SHARE) };
        });
      } catch (error) { if (missing(error)) return null; throw unavailable(); }
    },
    async token(room, identity, kind, screenShare, ttl) {
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 90) throw unavailable();
      const token = new AccessToken(settings.apiKey, settings.apiSecret, { identity, ttl });
      const sources = [TrackSource.MICROPHONE];
      if (kind === "video") {
        sources.push(TrackSource.CAMERA);
        if (screenShare) sources.push(TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO);
      }
      token.addGrant({ room, roomJoin: true, canSubscribe: true, canPublish: true, canPublishData: false,
        canUpdateOwnMetadata: false, canPublishSources: sources });
      return token.toJwt();
    },
    async webhook(body, authorization) {
      try {
        const event = await receiver.receive(body, authorization.replace(/^Bearer\s+/i, ""));
        if (!event.id || event.id.length > 128) throw new Error("Invalid event identifier");
        return { id: event.id, room: event.room?.name ?? "", kind: event.event };
      } catch { throw new HttpError(401, "invalid_livekit_webhook"); }
    },
  };
}
