package dev.chatapp.integration;

import android.app.Application;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;

public final class HarnessApp extends Application {
    static final String CHANNEL = "messages";

    @Override public void onCreate() {
        super.onCreate();
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL, "Chatapp test messages", NotificationManager.IMPORTANCE_DEFAULT));
        if (!BuildConfig.FIREBASE_API_KEY.isEmpty() && !BuildConfig.FIREBASE_APP_ID.isEmpty()
                && !BuildConfig.FIREBASE_SENDER_ID.isEmpty()) {
            FirebaseOptions options = new FirebaseOptions.Builder()
                .setApiKey(BuildConfig.FIREBASE_API_KEY)
                .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                .setProjectId(BuildConfig.FIREBASE_PROJECT)
                .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID).build();
            if (FirebaseApp.getApps(this).isEmpty()) FirebaseApp.initializeApp(this, options);
            FirebaseMessaging.getInstance().setAutoInitEnabled(true);
        }
    }
}
