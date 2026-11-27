package dev.chatapp.integration;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.util.UUID;

@RunWith(AndroidJUnit4.class)
public final class NativeHarnessTest {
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
}
