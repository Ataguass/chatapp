import { cert, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { Auth, DecodedIdToken } from "firebase-admin/auth";
import { HttpError } from "./service.ts";

const GOOGLE_PROVIDER = "google.com";
const MAX_AUTH_AGE_SECONDS = 5 * 60;
const invalidTokenCodes = new Set([
  "auth/argument-error",
  "auth/invalid-id-token",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/user-disabled",
  "auth/user-not-found",
]);

export type GoogleProof = {
  projectId: string;
  subject: string;
  firebaseUid: string;
  authenticatedAt: number;
};

export interface GoogleVerifier {
  verify(idToken: string): Promise<GoogleProof>;
}

function invalidProof() {
  return new HttpError(401, "invalid_google_proof");
}

function verificationError(error: unknown) {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    // Firebase Admin 14.5.1 wraps signing-key fetch failures as argument errors.
    const keyFetchFailed = error.code === "auth/argument-error" && error instanceof Error &&
      (error.message.startsWith("Error fetching public keys") || error.message.startsWith("Error while making request"));
    if (!keyFetchFailed && invalidTokenCodes.has(error.code)) return invalidProof();
  }
  return new HttpError(503, "auth_temporarily_unavailable");
}

export function createGoogleVerifier(
  projectId: string,
  auth: Pick<Auth, "verifyIdToken">,
  nowInSeconds = () => Math.floor(Date.now() / 1_000),
): GoogleVerifier {
  const issuer = `https://securetoken.google.com/${projectId}`;

  return {
    async verify(idToken) {
      let token: DecodedIdToken;
      try {
        token = await auth.verifyIdToken(idToken, true);
      } catch (error) {
        throw verificationError(error);
      }

      const subjects: unknown = token.firebase?.identities?.[GOOGLE_PROVIDER];
      const age = nowInSeconds() - token.auth_time;
      if (token.aud !== projectId || token.iss !== issuer || token.firebase?.sign_in_provider !== GOOGLE_PROVIDER ||
          !Array.isArray(subjects) || subjects.length !== 1 || typeof subjects[0] !== "string" || !subjects[0].trim() ||
          typeof token.uid !== "string" || !token.uid.trim() ||
          !Number.isSafeInteger(token.auth_time) || token.auth_time <= 0 || age < 0 || age > MAX_AUTH_AGE_SECONDS) {
        throw invalidProof();
      }

      return { projectId, subject: subjects[0], firebaseUid: token.uid, authenticatedAt: token.auth_time };
    },
  };
}

export function createFirebaseGoogleVerifier(projectId: string, credentialsFile: string): GoogleVerifier {
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error("Firebase Auth emulator mode is unsupported for Google authentication");
  }

  try {
    const app = initializeApp({ projectId, credential: cert(credentialsFile) }, "chatapp-google-auth");
    return createGoogleVerifier(projectId, getAuth(app));
  } catch {
    throw new Error("Firebase Google authentication initialization failed");
  }
}
