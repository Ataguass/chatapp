import { Router, type Response } from "express";
import { requireAuth, type AuthService } from "../auth/router.ts";
import { HttpError, type AuthContext } from "../auth/service.ts";
import type { CallHistory } from "./history.ts";
import { callIceConfiguration, type readIceSettings } from "./ice.ts";
import { callInvitation, type CallAction, type CallLifecycle } from "./lifecycle.ts";

function user(res: Response) {
  return (res.locals as { auth: AuthContext }).auth.user.id;
}

export function createCallsRouter(auth: AuthService, history: CallHistory, ice: ReturnType<typeof readIceSettings>,
  lifecycle?: CallLifecycle) {
  const router = Router();
  router.use(requireAuth(auth));
  router.get("/ice", (_req, res) => { res.json(callIceConfiguration(ice, user(res))); });
  router.get("/history", async (req, res) => {
    const { cursor } = req.query;
    if (cursor !== undefined && typeof cursor !== "string") throw new HttpError(400, "invalid_cursor");
    res.json(await history.list(user(res), cursor));
  });
  if (lifecycle) {
    const context = (res: Response) => (res.locals as { auth: AuthContext }).auth;
    router.post("/", async (req, res) => {
      const { body } = req;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => !["callId", "conversationId", "kind"].includes(key))) throw new HttpError(400, "invalid_call");
      const auth = context(res);
      const result = await lifecycle.start(auth, body);
      res.status(result.created ? 201 : 200).json(callInvitation(result.call, auth));
    });
    router.get("/:callId/invitation", async (req, res) => {
      const auth = context(res);
      res.json(callInvitation(await lifecycle.get(req.params.callId, auth), auth));
    });
    router.get("/invitations", async (_req, res) => { res.json(await lifecycle.incoming(context(res))); });
    const act = (action: CallAction): import("express").RequestHandler<{ callId: string }> => async (req, res) => {
      const auth = context(res);
      res.json(callInvitation(await lifecycle.act(req.params.callId, auth, action), auth));
    };
    router.post("/:callId/accept", act("accept"));
    router.post("/:callId/decline", act("decline"));
    router.post("/:callId/cancel", act("cancel"));
    router.post("/:callId/end", act("end"));
    router.post("/:callId/resume", act("resume"));
    router.post("/:callId/connecting", act("connecting"));
    router.post("/:callId/connected", act("connected"));
  }
  router.get("/:callId", async (req, res) => res.json(await history.get(req.params.callId, user(res))));
  return router;
}
