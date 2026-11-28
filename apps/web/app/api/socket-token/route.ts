import { cookies } from "next/headers";
import { validateSession } from "@/lib/server-auth";
import { rejectForeignRequest } from "@/lib/request-origin";
import { withUpstreamErrors } from "@/lib/server-upstream";

async function socketToken(request: Request, forceRefresh: boolean) {
  const rejected = rejectForeignRequest(request);
  if (rejected) return rejected;
  const session = await validateSession(await cookies(), forceRefresh);
  const headers = { "Cache-Control": "no-store" };
  return session ? Response.json({ accessToken: session.token, accessExpiresAt: session.accessExpiresAt }, { headers })
    : Response.json({ error: "unauthorized" }, { status: 401, headers });
}

export const GET = withUpstreamErrors((request: Request) => socketToken(request, false));
export const POST = withUpstreamErrors((request: Request) => socketToken(request, true));
