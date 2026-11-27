import { readFileSync } from "node:fs";

function principal(file: string) {
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    const email = (data as { client_email?: unknown } | null)?.client_email;
    if (typeof email === "string" && email.trim()) return email.trim().toLowerCase();
  } catch { /* Credential details are deliberately omitted. */ }
  throw new Error("Invalid Firebase service account identity");
}

export function requireSeparateFirebasePrincipals(identityFile: string, senderFile: string) {
  if (principal(identityFile) === principal(senderFile)) {
    throw new Error("Firebase Auth and message delivery require different service accounts");
  }
}
