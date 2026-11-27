import { Router, type RequestHandler, type Response } from "express";
import { requireAuth, type AuthService } from "../auth/router.ts";
import { HttpError, type AuthContext } from "../auth/service.ts";
import type { GroupCallService } from "./service.ts";
import type { GroupCallLimits } from "./settings.ts";

const context = (res: Response) => (res.locals as { auth: AuthContext }).auth;

export function createGroupCallsRouter(auth: AuthService, lifecycle: GroupCallService | undefined, limits: GroupCallLimits) {
  const router = Router();
  router.use(requireAuth(auth));
  router.get("/capabilities", (_req, res) => { res.json({ enabled: Boolean(lifecycle), maxParticipants: limits.participants,
    reconnectSeconds: limits.reconnectSeconds }); });
  const active = () => {
    if (!lifecycle) throw new HttpError(503, "group_calls_disabled");
    return lifecycle;
  };
  router.post("/", async (req, res) => {
    const value = req.body;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["callId", "conversationId", "kind"].includes(key))) {
      throw new HttpError(400, "invalid_request");
    }
    const result = await active().start(context(res), value);
    res.status(result.created ? 201 : 200).json(result.call);
  });
  router.get("/invitations", async (_req, res) => { res.json(await active().incoming(context(res))); });
  router.get("/history", async (req, res) => { res.json(await active().history(context(res), req.query.conversationId, req.query.cursor)); });
  const run = (action: "get" | "invitation" | "join" | "leave" | "accept" | "decline" | "participants" | "cancel" | "end"):
    RequestHandler<{ callId: string }> => async (req, res) => {
      const ctx = context(res), key = req.params.callId, service = active();
      const result = action === "cancel" || action === "end" ? await service.end(ctx, key, action === "cancel") : await service[action](ctx, key);
      res.json(result);
    };
  router.get("/:callId", run("get"));
  router.get("/:callId/invitation", run("invitation"));
  router.get("/:callId/participants", run("participants"));
  router.post("/:callId/join", run("join"));
  router.post("/:callId/accept", run("accept"));
  router.post("/:callId/decline", run("decline"));
  router.post("/:callId/leave", run("leave"));
  router.post("/:callId/cancel", run("cancel"));
  router.post("/:callId/end", run("end"));
  return router;
}
