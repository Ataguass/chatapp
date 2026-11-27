package dev.chatapp.integration;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.text.InputType;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialException;
import com.google.android.libraries.identity.googleid.GetGoogleIdOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;
import com.google.firebase.FirebaseApp;
import com.google.firebase.auth.FirebaseAuth;
import com.google.firebase.auth.GoogleAuthProvider;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import org.json.JSONObject;

public final class HarnessActivity extends Activity {
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private CancellationSignal signIn;
    private HarnessApi api;
    private EditText username, password, conversation, deviceId, callId;
    private TextView status;
    private LinearLayout column;

    @Override public void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        api = new HarnessApi(this);
        column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setPadding(24, 24, 24, 24);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(column);
        setContentView(scroll);
        status = new TextView(this);
        column.addView(status);
        status("Installation " + api.store.installationId() + (firebaseReady() ? " · Firebase configured" : " · Local API only"));
        username = field("Chatapp username");
        password = field("Chatapp password");
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        conversation = field("Conversation UUID");
        deviceId = field("Device UUID to revoke");
        callId = field("Call UUID");
        button("Register", () -> passwordSignIn(true));
        button("Sign in", () -> passwordSignIn(false));
        button("Sign in with Google", this::google);
        button("Refresh Chatapp session", () -> run("Session refreshed", api::refresh));
        button("Sync conversation", this::sync);
        button("Start voice invitation", () -> startCall("voice"));
        button("Start video invitation", () -> startCall("video"));
        button("Check invitation", () -> inspectCall(callId.getText().toString()));
        for (String action : new String[]{"accept", "decline", "cancel", "end", "resume"}) {
            button("Call " + action, () -> {
                String id = callId.getText().toString();
                network.execute(() -> {
                    try { status("Call state · " + api.callAction(id, action).getString("state")); }
                    catch (Exception error) { failed(error); }
                });
            });
        }
        button("Sync call history", () -> network.execute(() -> {
            try { status("Call history · " + api.authed("/calls/history", "GET", null).getJSONArray("calls").length() + " records"); }
            catch (Exception error) { failed(error); }
        }));
        button("Request microphone and camera", () ->
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA}, 2));
        button("Start group voice invitation", () -> startGroupCall("voice"));
        button("Start group video invitation", () -> startGroupCall("video"));
        button("Check group invitation", () -> inspectGroupCall(callId.getText().toString()));
        for (String action : new String[]{"join", "accept", "decline", "leave", "end"}) {
            button("Group call " + action, () -> {
                String id = callId.getText().toString();
                network.execute(() -> {
                    try {
                        JSONObject result = api.groupCallAction(id, action);
                        status(result.has("accessToken") ? "Media admission issued" : "Group call state · " + result.optString("state"));
                    } catch (Exception error) { failed(error); }
                });
            });
        }
        button("Refresh group participants", () -> {
            String id = callId.getText().toString();
            network.execute(() -> {
                try { status("Group participant records · " + api.groupCallParticipants(id)); }
                catch (Exception error) { failed(error); }
            });
        });
        button("Notification permission", () -> {
            if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
            else status(HarnessMessaging.mayNotify(this) ? "Notifications enabled" : "Notifications disabled in settings");
        });
        button("Register current Firebase token", () -> token(false));
        button("Rotate Firebase token and register", () -> token(true));
        button("Show current device", () -> network.execute(() -> {
            try { status("Current device " + api.currentDevice()); }
            catch (Exception error) { failed(error); }
        }));
        button("Revoke device", () -> {
            String raw = deviceId.getText().toString();
            run("Device revoked", () -> api.authed("/users/me/devices/" + UUID.fromString(raw), "DELETE", null));
        });
        button("Log out", () -> run("Logged out", () -> {
            api.logout();
            if (firebaseReady()) FirebaseAuth.getInstance().signOut();
            return null;
        }));
        route(getIntent());
    }

    private EditText field(String label) {
        EditText field = new EditText(this);
        field.setSingleLine();
        field.setHint(label);
        column.addView(field);
        return field;
    }

    private void button(String title, Runnable action) {
        Button button = new Button(this);
        button.setText(title);
        button.setOnClickListener(view -> action.run());
        column.addView(button);
    }

    private void status(String text) { runOnUiThread(() -> { if (!isDestroyed()) status.setText(text); }); }
    private boolean firebaseReady() { return !FirebaseApp.getApps(this).isEmpty(); }
    private void failed(Exception error) {
        status(error instanceof HarnessApi.Failure ? error.getMessage() + " · check session or input" : "Harness operation failed");
    }

    private interface Work { Object call() throws Exception; }
    private void run(String result, Work work) {
        network.execute(() -> {
            try { work.call(); status(result); }
            catch (Exception error) { failed(error); }
        });
    }

    private void passwordSignIn(boolean register) {
        String name = username.getText().toString(), value = password.getText().toString();
        password.setText("");
        run("Signed in", () -> api.signIn(name, value, register));
    }

    private void token(boolean rotate) {
        if (!firebaseReady()) { status("Firebase configuration required"); return; }
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        Runnable register = () -> messaging.getToken().addOnSuccessListener(value ->
            run("Current Firebase token registered", () -> { api.replacePushToken(value); return null; }))
            .addOnFailureListener(error -> status("Could not obtain a Firebase registration token"));
        if (rotate) messaging.deleteToken().addOnSuccessListener(value -> register.run())
            .addOnFailureListener(error -> status("Could not rotate Firebase registration token"));
        else register.run();
    }

    private void google() {
        if (!firebaseReady() || BuildConfig.GOOGLE_WEB_CLIENT_ID.isEmpty()) {
            status("Firebase and Google Web client configuration required");
            return;
        }
        String name = username.getText().toString();
        if (signIn != null) signIn.cancel();
        signIn = new CancellationSignal();
        GetGoogleIdOption option = new GetGoogleIdOption.Builder().setServerClientId(BuildConfig.GOOGLE_WEB_CLIENT_ID)
            .setFilterByAuthorizedAccounts(false).build();
        CredentialManager.create(this).getCredentialAsync(this, new GetCredentialRequest.Builder().addCredentialOption(option).build(),
            signIn, getMainExecutor(), new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override public void onError(GetCredentialException error) { status("Google credentials unavailable or canceled"); }
                @Override public void onResult(GetCredentialResponse result) {
                    if (!(result.getCredential() instanceof CustomCredential custom)
                        || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(custom.getType())) {
                        status("Unexpected Google credential"); return;
                    }
                    try {
                        String idToken = GoogleIdTokenCredential.createFrom(custom.getData()).getIdToken();
                        FirebaseAuth.getInstance().signInWithCredential(GoogleAuthProvider.getCredential(idToken, null))
                            .addOnSuccessListener(signed -> signed.getUser().getIdToken(false)
                                .addOnSuccessListener(proof -> run("Google session established", () -> api.signInGoogle(proof.getToken(), name)))
                                .addOnFailureListener(error -> status("Firebase identity proof unavailable")))
                            .addOnFailureListener(error -> status("Firebase Google sign-in failed"));
                    } catch (Exception error) { status("Google credential could not be verified"); }
                }
            });
    }

    private void sync() {
        String id = conversation.getText().toString();
        network.execute(() -> {
            try { status("Conversation synchronized · " + api.sync(id) + " changes"); }
            catch (Exception error) { failed(error); }
        });
    }

    private void route(Intent intent) {
        String routedCall = HarnessMessaging.tappedCall(intent);
        if (routedCall != null) {
            callId.setText(routedCall);
            if (intent.getBooleanExtra("groupCall", false)) inspectGroupCall(routedCall);
            else inspectCall(routedCall);
            return;
        }
        String id = HarnessMessaging.tappedConversation(this, intent);
        if (id != null) { conversation.setText(id); sync(); }
    }

    private void inspectCall(String id) {
        network.execute(() -> {
            try { status("Call state · " + api.callState(id).getString("state")); }
            catch (Exception error) { failed(error); }
        });
    }

    private void inspectGroupCall(String id) {
        network.execute(() -> {
            try { status("Group invitation · " + api.groupCallInvitation(id).optString("state")); }
            catch (Exception error) { failed(error); }
        });
    }

    private void startGroupCall(String kind) {
        String value = callId.getText().toString().trim();
        String id = value.isEmpty() ? UUID.randomUUID().toString() : value;
        callId.setText(id);
        String conversationId = conversation.getText().toString();
        network.execute(() -> {
            try { status("Group call state · " + api.startGroupCall(id, conversationId, kind).getString("state")); }
            catch (Exception error) { failed(error); }
        });
    }

    private void startCall(String kind) {
        String entered = callId.getText().toString().trim();
        String id = entered.isEmpty() ? UUID.randomUUID().toString() : entered;
        callId.setText(id);
        String conversationId = conversation.getText().toString();
        network.execute(() -> {
            try { status("Call state · " + api.startCall(id, conversationId, kind).getString("state")); }
            catch (Exception error) { failed(error); }
        });
    }

    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); route(intent); }
    @Override public void onRequestPermissionsResult(int code, String[] names, int[] grants) {
        super.onRequestPermissionsResult(code, names, grants);
        if (code == 1) status(HarnessMessaging.mayNotify(this) ? "Notifications enabled" : "Notifications denied");
        if (code == 2) status("Microphone " + permission(Manifest.permission.RECORD_AUDIO) + " · Camera " + permission(Manifest.permission.CAMERA));
    }
    private String permission(String name) {
        return checkSelfPermission(name) == android.content.pm.PackageManager.PERMISSION_GRANTED ? "granted" : "denied";
    }
    @Override protected void onDestroy() {
        if (signIn != null) signIn.cancel();
        network.shutdown();
        super.onDestroy();
    }
}
