package dev.chatapp.integration;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

final class SessionStore {
    private static final String ALIAS = "chatapp-harness-session";
    private final SharedPreferences values;

    SessionStore(Context context) {
        values = context.getSharedPreferences("chatapp-harness", Context.MODE_PRIVATE);
    }

    String installationId() {
        synchronized (SessionStore.class) {
            String id = values.getString("installation", null);
            if (id == null) {
                id = UUID.randomUUID().toString();
                if (!values.edit().putString("installation", id).commit()) throw new IllegalStateException("Installation storage unavailable");
            }
            return id;
        }
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        if (key != null) return key;
        synchronized (SessionStore.class) {
            store.load(null);
            key = (SecretKey) store.getKey(ALIAS, null);
            if (key != null) return key;
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return generator.generateKey();
        }
    }

    JSONObject session() throws Exception {
        String stored = values.getString("session", null);
        if (stored == null) return null;
        String[] encoded = stored.split(":", 2);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(encoded[0], Base64.NO_WRAP)));
        return new JSONObject(new String(cipher.doFinal(Base64.decode(encoded[1], Base64.NO_WRAP)), StandardCharsets.UTF_8));
    }

    void save(JSONObject session) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        String encoded = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":"
            + Base64.encodeToString(cipher.doFinal(session.toString().getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        if (!values.edit().putString("session", encoded).commit()) throw new IllegalStateException("Session storage unavailable");
    }

    void clear() {
        values.edit().remove("session").apply();
    }
}
