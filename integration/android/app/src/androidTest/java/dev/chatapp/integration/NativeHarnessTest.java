package dev.chatapp.integration;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.Assume;
import org.junit.runner.RunWith;
import java.util.UUID;

@RunWith(AndroidJUnit4.class)
public final class NativeHarnessTest {
    @Test public void groupCallInvitationAdmissionAndStaleWake() throws Exception {
        Assume.assumeTrue("Run against a disposable API with LiveKit enabled", "true".equals(InstrumentationRegistry.getArguments().getString("groupCalls")));
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertTrue(BuildConfig.API_ORIGIN.startsWith("http://127.0.0.1:"));
        HarnessApi api = new HarnessApi(context);
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        String password = "synthetic group call harness password";
        String recipientId = api.signIn("gc_to_" + suffix, password, true).getString("id");
        JSONObject recipient = api.store.session();
        api.signIn("gc_from_" + suffix, password, true);
        JSONObject owner = api.store.session();
        String conversation = api.authed("/conversations/groups", "POST", new JSONObject().put("title", "Fixture group")
            .put("userIds", new org.json.JSONArray().put(recipientId))).getString("id");
        assertTrue(api.authed("/group-calls/capabilities", "GET", null).getBoolean("enabled"));
        String call = UUID.randomUUID().toString();
        assertEquals("active", api.startGroupCall(call, conversation, "video").getString("state"));
        try {
            api.store.save(recipient);
            assertEquals("pending", api.groupCallInvitation(call).getString("state"));
            assertEquals(HarnessMessaging.mayNotify(context), HarnessMessaging.verifyCallAndNotify(context, api, "group_call_incoming", call));
            JSONObject joined = api.groupCallAction(call, "accept");
            assertTrue(joined.getString("url").startsWith("ws"));
            assertFalse(joined.getString("accessToken").isEmpty());
            assertEquals(1, api.groupCallParticipants(call));
            assertFalse(HarnessMessaging.verifyCallAndNotify(context, api, "group_call_incoming", call));
            api.groupCallAction(call, "leave");
            android.os.SystemClock.sleep(2300);
            assertTrue(api.groupCallAction(call, "join").has("accessToken"));
        } finally {
            api.store.save(owner);
            assertEquals("ended", api.groupCallAction(call, "end").getString("state"));
            api.logout();
        }
    }
    @Test public void bearerRefreshDeviceRevocationAndNotificationRoute() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertTrue("Instrumentation creates fixtures and requires a loopback API", BuildConfig.API_ORIGIN.startsWith("http://127.0.0.1:"));
        HarnessApi api = new HarnessApi(context);
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 14);
        String password = "synthetic Android harness password";
        String first = "harness_" + suffix;
        String id = api.signIn(first, password, true).getString("id");
        api.logout();
        assertEquals(id, api.signIn(first, password, false).getString("id"));
        String installation = api.store.installationId();
        Bundle evidence = new Bundle();
        evidence.putString("fixture_installation", installation);
        InstrumentationRegistry.getInstrumentation().sendStatus(2, evidence);
        String device = api.currentDevice();
        String oldAccess = api.store.session().getString("accessToken");
        assertNotEquals(oldAccess, api.refresh().getString("accessToken"));
        assertEquals(id, api.authed("/auth/me", "GET", null).getString("id"));
        JSONObject receiver = api.store.session();

        api.signIn("peer_" + suffix, password, true);
        JSONObject direct = api.authed("/conversations/direct", "POST", new JSONObject().put("userId", id));
        String conversation = direct.getString("id");
        JSONObject sent = api.authed("/conversations/" + conversation + "/messages", "POST",
            new JSONObject().put("content", "Synthetic harness message").put("clientMessageId", UUID.randomUUID().toString()));
        api.logout();

        api.store.save(receiver);
        Intent tap = HarnessMessaging.routeIntent(context, "message", conversation, sent.getString("id"));
        assertEquals(conversation, HarnessMessaging.tappedConversation(context, tap));
        assertEquals(1, api.sync(conversation));
        assertNull(HarnessMessaging.routeIntent(context, "message", "invalid", sent.getString("id")));
        boolean permitted = HarnessMessaging.mayNotify(context);
        String expected = InstrumentationRegistry.getArguments().getString("expectNotifications");
        if (expected != null) assertEquals(Boolean.parseBoolean(expected), permitted);
        assertEquals(permitted, HarnessMessaging.post(context, tap));

        api.authed("/users/me/devices/" + device, "DELETE", null);
        try { api.authed("/auth/me", "GET", null); fail("Revoked bearer accepted"); }
        catch (HarnessApi.Failure error) { assertEquals(401, error.status); }
        api.logout();
        assertNull(api.store.session());
        assertEquals(installation, api.store.installationId());
    }

    @Test public void durableInvitationAndStaleWakeUp() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertTrue(BuildConfig.API_ORIGIN.startsWith("http://127.0.0.1:"));
        String mediaPermission = InstrumentationRegistry.getArguments().getString("expectMedia");
        if (mediaPermission != null) {
            int expected = Boolean.parseBoolean(mediaPermission) ? android.content.pm.PackageManager.PERMISSION_GRANTED :
                android.content.pm.PackageManager.PERMISSION_DENIED;
            assertEquals(expected, context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO));
            assertEquals(expected, context.checkSelfPermission(android.Manifest.permission.CAMERA));
        }
        HarnessApi api = new HarnessApi(context);
        String prefix = UUID.randomUUID().toString().replace("-", "").substring(0, 14);
        String password = "synthetic call harness password";
        String recipient = api.signIn("call_rec_" + prefix, password, true).getString("id");
        JSONObject recipientSession = api.store.session();
        api.signIn("call_from_" + prefix, password, true);
        JSONObject callerSession = api.store.session();
        String conversation = api.authed("/conversations/direct", "POST", new JSONObject().put("userId", recipient)).getString("id");
        String first = UUID.randomUUID().toString();
        assertEquals("ringing", api.startCall(first, conversation, "voice").getString("state"));
        api.store.save(recipientSession);
        Intent hint = HarnessMessaging.callRoute(context, first);
        assertEquals(first, HarnessMessaging.tappedCall(hint));
        assertEquals("ringing", api.callState(first).getString("state"));
        assertEquals(HarnessMessaging.mayNotify(context), HarnessMessaging.verifyCallAndNotify(context, api, "incoming_call", first));
        assertEquals("accepted", api.callAction(first, "accept").getString("state"));
        assertFalse(HarnessMessaging.verifyCallAndNotify(context, api, "incoming_call", first));
        assertEquals("accepted", api.callAction(first, "resume").getString("state"));
        assertEquals("ended", api.callAction(first, "end").getString("state"));
        api.store.save(callerSession);
        String second = UUID.randomUUID().toString();
        api.startCall(second, conversation, "video");
        assertEquals("canceled", api.callAction(second, "cancel").getString("state"));
        api.store.save(recipientSession);
        assertFalse(HarnessMessaging.verifyCallAndNotify(context, api, "incoming_call", second));
        assertEquals(2, api.authed("/calls/history", "GET", null).getJSONArray("calls").length());
        api.logout();
    }
}
