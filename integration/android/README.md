# Chatapp Android integration harness

The harness exercises the existing `/v1` API from Android. It stores Chatapp sessions with Android Keystore, assigns a UUID per installation, and opens the relevant conversation when a message notification is tapped. The harness package is `dev.chatapp.integration`.

## Local build and instrumentation

Use JDK 17, Gradle 8.9, Android SDK Platform 35, Build Tools 34.0.0, and a test emulator or device. Start a disposable Chatapp backend with PostgreSQL and Redis, publish its API on host loopback port 14090, and leave Firebase delivery disabled. Run these commands from the repository root, with a single test device selected in ADB.

```sh
gradle --project-dir integration/android -PchatappUrl=http://127.0.0.1:14090 :app:assembleDebug :app:assembleDebugAndroidTest
adb reverse tcp:14090 tcp:14090
adb install -r integration/android/app/build/outputs/apk/debug/app-debug.apk
adb install -r integration/android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w dev.chatapp.integration.test/androidx.test.runner.AndroidJUnitRunner
```

The test creates synthetic accounts, checks bearer login and refresh, opens a direct conversation, sends a message, validates the simulated notification route, syncs the conversation, and verifies that device revocation rejects the old bearer. On API 33 and later, repeat with notifications denied and granted in Android settings. Add `-e expectNotifications false` or `-e expectNotifications true` immediately before the instrumentation runner to assert the selected state. Uninstall and reinstall the test packages to check that a new installation UUID is issued. The instrumentation output includes the synthetic installation UUID for comparison. The debug variant accepts HTTP on device loopback for ADB forwarding. Use HTTPS for staging.

The Phase 4 test also creates a call, validates the simulated incoming hint against the real API, and exercises accepting, resuming, ending, canceling, and refreshing history. A delayed hint cannot display an accepted or canceled invitation. Grant or deny microphone and camera permissions in Android settings and add `-e expectMedia true` or `-e expectMedia false` to assert them in instrumentation. The harness displays call state and uses normal notification permission and time limits. Two-device media, real FCM wake-ups, and lifecycle behavior are covered by the [physical verification matrix](../../docs/direct-calling.md#physical-android-verification).

### Group calls

Add `-e groupCalls true` to enable the group call scenario against a disposable API connected to LiveKit. The test exercises a native bearer, a synthetic incoming hint, acceptance, a room grant, participant lookup, leaving and stale notification handling. On Android 13 and later, run it once with notification and media permissions denied and once with them granted. The harness exercises the group control plane and does not carry media. Test the following with a staging-only native LiveKit client, synthetic accounts and physical Android devices.

| Scenario | Expected result |
| --- | --- |
| Voice on Wi-Fi and mixed Wi-Fi/cellular | Two or more accounts join, hear audio, toggle mute and observe active speakers. The pinned room grant allows microphone only. |
| Video and screen share | On Wi-Fi, then mixed networks, verify camera permissions, audio/video and codec negotiation. A video-call admin can share a screen and a standard member cannot publish a screen track. |
| Network transitions | Switch Wi-Fi to cellular and back. Test airplane mode within and beyond the reconnect window, rejoining with a fresh grant, and relay-only connectivity through the approved Coturn route. |
| Multiple devices and offline alerting | Register eligible test installations. Verify real FCM foreground/background/ordinary process termination behavior, one device admission per account, cancellation and expiry suppression, and mute, notification permission and token-rotation behavior. |
| Revocation | Remove the participant, revoke the active device/session and delete the group in separate calls. Verify media stops, an old room grant fails and the remaining users can create a new room. |
| Background and interruption | Cover lock screen, microphone/privacy switches, Bluetooth routes, incoming cellular calls and network loss. Record join/recovery latency and media quality for each network. |

The [native call flow](../../docs/group-calling.md#what-a-native-client-should-do) specifies the REST, LiveKit and Socket.IO interactions. Production FCM stays disabled during these checks. iOS signing, physical iOS media and APNs delivery remain future gates.

## Live provider setup

Use `chatapp-ataguas` with the project owner's authorization and an isolated HTTPS Chatapp instance with synthetic accounts. Enable the Google provider in Firebase Authentication. Register `dev.chatapp.integration` as a Firebase Android app and add the SHA-1 and SHA-256 fingerprints of the APK signing key. Obtain the fingerprints with `gradle --project-dir integration/android :app:signingReport`. Install on a device with Google Play services and sign in with dedicated test Google accounts.

Create the ignored `integration/android/firebase.properties` with these public client settings. The Web OAuth client ID must belong to the same Firebase project. Server service-account keys belong on the backend host. [Firebase Google sign-in on Android](https://firebase.google.com/docs/auth/android/google-signin) · [Firebase Cloud Messaging on Android](https://firebase.google.com/docs/cloud-messaging/android/get-started)

```properties
chatappUrl=https://your-staging-api.example.com
firebaseProject=chatapp-ataguas
firebaseApiKey=YOUR_ANDROID_PUBLIC_API_KEY
firebaseAppId=YOUR_ANDROID_FIREBASE_APP_ID
firebaseSenderId=YOUR_PROJECT_NUMBER
googleWebClientId=YOUR_WEB_OAUTH_CLIENT_ID
```

Build and install the APK again. The staging flag sequence and separate backend credentials are documented in [the deployment runbook](../../docs/deployment.md#phase-3-provider-verification-and-rollback).

| Scenario | Procedure and expected result |
| --- | --- |
| Google signup and sign-in | Enter a new Chatapp username and use **Sign in with Google**. Log out and sign in again with the same Google account. Confirm the same Chatapp user and installation are selected. Use the existing web UI or authenticated API for password-protected linking, unlinking and recovery. |
| Registration and rotation | Use **Register current Firebase token**, then **Rotate Firebase token and register**. Confirm one current binding for the installation and delivery to the replacement token. |
| Foreground and background | Have a fixture peer send a new unread message in each state. Check the generic notice, then tap it and confirm the intended conversation syncs. |
| Ordinary process termination | Background the app and run `adb shell am kill dev.chatapp.integration` on the designated test device. Confirm the process exited, send a new message and verify that the background notification opens the intended conversation. |
| Force-stop | Force-stop the test app, send a message, and confirm it does not receive a new notification while stopped. Launch the app manually and verify that synchronization retrieves the durable message. |
| Permission denied | Deny notifications, send a new message and confirm there is no visible notification. Open the conversation and confirm it syncs. Grant permission and repeat with a fresh message. |
| Reinstall and multiple installations | Record the installation UUID and revoke the fixture's old device before uninstall testing. Reinstall and confirm a new UUID. Sign in to the same Chatapp account on a second device or Play-enabled emulator. Register each installation and verify one notification per eligible device. Revoke one installation and verify only the other receives the next notification. |
| Logout and eligibility | Log out of a fixture installation. Verify it stops receiving new notifications. Repeat with push disabled, a muted conversation, a block, group removal and fixture account deletion. Check for no provider send once each restriction is active. |

Firebase handles notification-and-data background delivery and provides the data in the launcher intent after a tap. Android's force-stopped state has separate delivery rules. A synthetic call to the harness notification handler covers routing and permission logic only. [FCM receiving behavior](https://firebase.google.com/docs/cloud-messaging/android/receive-messages) · [Android stopped-state behavior](https://developer.android.com/about/versions/15/behavior-changes-all)
