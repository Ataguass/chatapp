package dev.chatapp.integration;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.UUID;

public final class HarnessMessaging extends FirebaseMessagingService {
    @Override public void onNewToken(String token) {
        try { new HarnessApi(this).replacePushToken(token); }
        catch (Exception ignored) { /* The activity retries using the current token after sign-in. */ }
    }

    @Override public void onMessageReceived(RemoteMessage message) {
        Intent tap = routeIntent(this, message.getData().get("type"), message.getData().get("conversationId"),
            message.getData().get("messageId"));
        post(this, tap);
    }

    static boolean post(Context context, Intent tap) {
        if (tap == null || !mayNotify(context)) return false;
        PendingIntent target = PendingIntent.getActivity(context, 0, tap,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(context, HarnessApp.CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("New message")
            .setContentText("Open Chatapp to view your message").setAutoCancel(true).setContentIntent(target).build();
        context.getSystemService(NotificationManager.class).notify(tap.getStringExtra("messageId"), 0, notification);
        return true;
    }

    static boolean mayNotify(Context context) {
        return (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED) && context.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    static Intent routeIntent(Context context, String type, String conversation, String message) {
        if (!"message".equals(type) || conversation == null || message == null) return null;
        try {
            String conversationId = UUID.fromString(conversation).toString();
            String messageId = UUID.fromString(message).toString();
            return new Intent(context, HarnessActivity.class).setAction(Intent.ACTION_VIEW)
                .setData(Uri.parse("chatapp-harness://message/" + messageId))
                .putExtra("type", type).putExtra("conversationId", conversationId).putExtra("messageId", messageId);
        } catch (IllegalArgumentException error) { return null; }
    }

    static String tappedConversation(Context context, Intent intent) {
        if (intent == null) return null;
        Intent checked = routeIntent(context, intent.getStringExtra("type"), intent.getStringExtra("conversationId"),
            intent.getStringExtra("messageId"));
        return checked == null ? null : checked.getStringExtra("conversationId");
    }
}
