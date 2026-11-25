import { initializeApp, type FirebaseOptions } from "@firebase/app";
import {
  browserPopupRedirectResolver, GoogleAuthProvider, inMemoryPersistence, initializeAuth, signInWithPopup, signOut,
} from "@firebase/auth";

export type FirebaseWebConfig = Required<Pick<FirebaseOptions, "apiKey" | "projectId" | "authDomain" | "appId">>;

export function createGooglePopup(config: FirebaseWebConfig) {
  const app = initializeApp(config, "chatapp-google-web");
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  return async function requestGoogleIdToken() {
    try {
      const credential = await signInWithPopup(auth, provider, browserPopupRedirectResolver);
      return await credential.user.getIdToken();
    } finally {
      await signOut(auth).catch(() => undefined);
    }
  };
}
