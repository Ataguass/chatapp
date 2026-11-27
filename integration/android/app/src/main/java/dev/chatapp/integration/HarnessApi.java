package dev.chatapp.integration;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;
import org.json.JSONArray;
import org.json.JSONTokener;

final class HarnessApi {
    private static final Object ROTATION = new Object();
    final SessionStore store;
    private final String origin;

    HarnessApi(Context context) {
        store = new SessionStore(context);
        URI uri = URI.create(BuildConfig.API_ORIGIN);
        boolean local = BuildConfig.DEBUG && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost());
        if ((!local && !"https".equals(uri.getScheme())) || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null || !uri.getPath().replace("/", "").isEmpty()) {
            throw new IllegalArgumentException("Set an HTTPS API origin");
        }
        origin = uri.toString().replaceAll("/+$", "");
    }

    static final class Failure extends Exception {
        final int status;
        Failure(int status) { super("HTTP " + status); this.status = status; }
    }

    private Object exchange(String path, String method, JSONObject input, String bearer) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) URI.create(origin + "/v1" + path).toURL().openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setRequestMethod(method);
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(5000);
        if (bearer != null) conn.setRequestProperty("Authorization", "Bearer " + bearer);
        try {
            if (input != null) {
                byte[] bytes = input.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(bytes.length);
                conn.setRequestProperty("Content-Type", "application/json");
                try (var out = conn.getOutputStream()) { out.write(bytes); }
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) throw new Failure(status);
            if (status == 204) return new JSONObject();
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                for (int count; (count = in.read(buffer)) != -1;) {
                    if (body.size() + count > 1_048_576) throw new IllegalStateException("Response too large");
                    body.write(buffer, 0, count);
                }
                return new JSONTokener(new String(body.toByteArray(), StandardCharsets.UTF_8)).nextValue();
            }
        } finally { conn.disconnect(); }
    }

    private JSONObject request(String path, String method, JSONObject input, String bearer) throws Exception {
        return (JSONObject) exchange(path, method, input, bearer);
    }

    private JSONObject device(JSONObject input) throws Exception {
        return input.put("installationId", store.installationId()).put("platform", "android").put("deviceName", "Chatapp Android test");
    }

    JSONObject signIn(String username, String password, boolean register) throws Exception {
        JSONObject result = request(register ? "/auth/register" : "/auth/login", "POST",
            device(new JSONObject().put("username", username).put("password", password)), null);
        store.save(result);
        return result.getJSONObject("user");
    }

    JSONObject signInGoogle(String firebaseToken, String username) throws Exception {
        JSONObject result = request("/auth/google/continue", "POST", device(new JSONObject().put("idToken", firebaseToken)), null);
        if (result.has("signupGrant")) {
            result = request("/auth/google/signup", "POST", new JSONObject().put("signupGrant", result.getString("signupGrant"))
                .put("username", username), null);
        }
        store.save(result);
        return result.getJSONObject("user");
    }

    JSONObject refresh() throws Exception {
        JSONObject known = store.session();
        if (known == null) throw new Failure(401);
        synchronized (ROTATION) {
            JSONObject current = store.session();
            if (current == null) throw new Failure(401);
            if (!known.getString("refreshToken").equals(current.getString("refreshToken"))) return current;
            JSONObject result = request("/auth/refresh", "POST", new JSONObject().put("refreshToken", current.getString("refreshToken")), null);
            store.save(result);
            return result;
        }
    }

    JSONObject authed(String path, String method, JSONObject input) throws Exception {
        JSONObject current = store.session();
        if (current == null) throw new Failure(401);
        return request(path, method, input, current.getString("accessToken"));
    }

    void replacePushToken(String token) throws Exception {
        authed("/push/tokens/current", "PUT", new JSONObject().put("token", token));
    }

    JSONObject callState(String id) throws Exception {
        return authed("/calls/" + UUID.fromString(id) + "/invitation", "GET", null);
    }

    JSONObject startCall(String id, String conversation, String kind) throws Exception {
        return authed("/calls", "POST", new JSONObject().put("callId", UUID.fromString(id).toString())
            .put("conversationId", UUID.fromString(conversation).toString()).put("kind", kind));
    }

    JSONObject callAction(String id, String action) throws Exception {
        return authed("/calls/" + UUID.fromString(id) + "/" + action, "POST", null);
    }

    JSONObject startGroupCall(String id, String conversation, String kind) throws Exception {
        return authed("/group-calls", "POST", new JSONObject().put("callId", UUID.fromString(id).toString())
            .put("conversationId", UUID.fromString(conversation).toString()).put("kind", kind));
    }

    JSONObject groupCallInvitation(String id) throws Exception {
        return authed("/group-calls/" + UUID.fromString(id) + "/invitation", "GET", null);
    }

    JSONObject groupCallAction(String id, String action) throws Exception {
        return authed("/group-calls/" + UUID.fromString(id) + "/" + action, "POST", null);
    }

    int groupCallParticipants(String id) throws Exception {
        JSONObject current = store.session();
        if (current == null) throw new Failure(401);
        return ((JSONArray) exchange("/group-calls/" + UUID.fromString(id) + "/participants", "GET", null,
            current.getString("accessToken"))).length();
    }

    String currentDevice() throws Exception {
        JSONObject current = store.session();
        if (current == null) throw new Failure(401);
        JSONArray devices = (JSONArray) exchange("/users/me/devices", "GET", null, current.getString("accessToken"));
        for (int index = 0; index < devices.length(); index++) {
            JSONObject item = devices.getJSONObject(index);
            if (item.getBoolean("current")) return item.getString("id");
        }
        throw new IllegalStateException("Current device missing");
    }

    void logout() throws Exception {
        synchronized (ROTATION) {
            try { authed("/auth/logout", "POST", null); }
            catch (Failure error) { if (error.status != 401) throw error; }
            store.clear();
        }
    }

    int sync(String id) throws Exception {
        String conversation = UUID.fromString(id).toString();
        String revision = "0";
        int changed = 0;
        for (int page = 0; page < 20; page++) {
            JSONObject result = authed("/conversations/" + conversation + "/sync?after=" + revision, "GET", null);
            changed += result.getJSONArray("messages").length() + result.getJSONArray("removedMessageIds").length();
            revision = result.getString("cursor");
            if (!result.getBoolean("hasMore")) return changed;
        }
        throw new IllegalStateException("Harness reached its sync limit");
    }
}
