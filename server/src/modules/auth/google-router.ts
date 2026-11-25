import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import type { GoogleAuthService } from "./google-service.ts";
import { bodyObject, deviceFields, requireAuth, stringField, type AuthControls, type AuthService } from "./router.ts";
import { HttpError, type AuthContext } from "./service.ts";
import { authSource, enforceAuthThrottle } from "./throttle.ts";

type GoogleAuthControls = Pick<AuthControls, "revokeUserSessions"> & Partial<Pick<AuthControls, "throttle">>;

export function createGoogleRouter(auth: AuthService, google: GoogleAuthService, controls?: GoogleAuthControls) {
  const router = Router();

  async function limitSource(req: Request, res: Response, next: NextFunction) {
    await enforceAuthThrottle(controls?.throttle, "google_exchange", res, authSource(req));
    next();
  }

  function limitAccount(res: Response, username: string) {
    return enforceAuthThrottle(controls?.throttle, "account_change", res, undefined, username);
  }

  router.post("/continue", limitSource, async (req, res) => {
    const body = bodyObject(req.body);
    const result = await google.continue(stringField(body, "idToken"), deviceFields(body));
    res.status(result.status).json(result.body);
  });

  router.post("/signup", limitSource, async (req, res) => {
    const body = bodyObject(req.body);
    const signupGrant = stringField(body, "signupGrant");
    const username = stringField(body, "username");
    const displayName = body.displayName === undefined ? undefined : stringField(body, "displayName");
    res.status(201).json(await google.signup(signupGrant, username, displayName));
  });

  router.get("/link", requireAuth(auth), async (_req, res) => {
    const context = (res.locals as { auth: AuthContext }).auth;
    res.json(await google.linkStatus(context));
  });

  router.post("/link", limitSource, requireAuth(auth), async (req, res) => {
    const context = (res.locals as { auth: AuthContext }).auth;
    await limitAccount(res, context.user.username);
    const body = bodyObject(req.body);
    await google.link(context, stringField(body, "currentPassword"), stringField(body, "idToken"));
    res.status(204).end();
  });

  router.post("/recovery", limitSource, async (req, res) => {
    const body = bodyObject(req.body);
    res.json(await google.recovery(stringField(body, "idToken"), username => limitAccount(res, username)));
  });

  router.post("/password-reset", limitSource, async (req, res) => {
    const body = bodyObject(req.body);
    const userId = await google.resetPassword(
      stringField(body, "resetGrant"), stringField(body, "newPassword"), username => limitAccount(res, username),
    );
    controls?.revokeUserSessions(userId);
    res.status(204).end();
  });

  router.post("/confirm", limitSource, requireAuth(auth), async (req, res) => {
    const context = (res.locals as { auth: AuthContext }).auth;
    await limitAccount(res, context.user.username);
    const body = bodyObject(req.body);
    const action = body.action;
    if (action !== "recovery_codes" && action !== "delete_account") throw new HttpError(400, "invalid_request");
    res.json(await google.confirm(context, action, stringField(body, "idToken")));
  });

  router.delete("/link", limitSource, requireAuth(auth), async (req, res) => {
    const context = (res.locals as { auth: AuthContext }).auth;
    await limitAccount(res, context.user.username);
    const body = bodyObject(req.body);
    if (await google.unlink(context, stringField(body, "currentPassword"))) {
      controls?.revokeUserSessions(context.user.id);
    }
    res.status(204).end();
  });

  return router;
}
