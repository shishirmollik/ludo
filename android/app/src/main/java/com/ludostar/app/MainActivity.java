package com.ludostar.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int REQ_NOTIF_PERM = 1001;
    private boolean pendingBatteryPrompt = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestRuntimeNotificationPermission(false);
    }

    @Override
    public void onStart() {
        super.onStart();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            WebSettings settings = webView.getSettings();
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(true);
            settings.setJavaScriptCanOpenWindowsAutomatically(true);
            webView.addJavascriptInterface(new LudoAndroidBridge(), "LudoAndroidBridge");
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putBoolean("activityActive", true).apply();
        syncBackgroundServiceFromPrefs();
    }

    @Override
    public void onPause() {
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putBoolean("activityActive", false).apply();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIF_PERM) {
            syncBackgroundServiceFromPrefs();
            if (pendingBatteryPrompt) {
                pendingBatteryPrompt = false;
                openBatteryOptimizationPrompt();
            }
        }
    }

    private boolean checkPostNotificationsGranted() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    private boolean checkBatteryOptimizationIgnored() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
    }

    @SuppressLint("BatteryLife")
    private void openBatteryOptimizationPrompt() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !checkBatteryOptimizationIgnored()) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(intent);
            } catch (Exception ignored) {
                // Fallback safely on OEM ROMs without standard battery dialog
            }
        }
    }

    private void requestRuntimeNotificationPermission(boolean includeBatteryPrompt) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !checkPostNotificationsGranted()) {
            pendingBatteryPrompt = includeBatteryPrompt;
            ActivityCompat.requestPermissions(
                this,
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                REQ_NOTIF_PERM
            );
            return;
        }
        if (includeBatteryPrompt) {
            openBatteryOptimizationPrompt();
        }
    }

    private void syncBackgroundServiceFromPrefs() {
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        try {
            Intent serviceIntent = new Intent(this, ChatBackgroundService.class);
            if (ChatBackgroundService.shouldRunService(prefs)) {
                serviceIntent.setAction(ChatBackgroundService.ACTION_START_OR_SYNC);
                ContextCompat.startForegroundService(this, serviceIntent);
            } else {
                serviceIntent.setAction(ChatBackgroundService.ACTION_STOP);
                stopService(serviceIntent);
            }
        } catch (Exception ignored) {
            // ignore
        }
    }

    private class LudoAndroidBridge {
        @JavascriptInterface
        public boolean hasNotificationPermission() {
            return checkPostNotificationsGranted();
        }

        @JavascriptInterface
        public boolean isBatteryOptimizationIgnored() {
            return checkBatteryOptimizationIgnored();
        }

        @JavascriptInterface
        public void requestNotificationPermissions(boolean includeBatteryPrompt) {
            runOnUiThread(() -> requestRuntimeNotificationPermission(includeBatteryPrompt));
        }

        @JavascriptInterface
        public void syncNotificationConfig(String jsonConfig) {
            if (jsonConfig == null) return;
            try {
                JSONObject obj = new JSONObject(jsonConfig);
                SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
                SharedPreferences.Editor ed = prefs.edit();

                if (obj.has("enabled")) ed.putBoolean("enabled", obj.optBoolean("enabled", false));
                if (obj.has("alwaysOn247")) ed.putBoolean("alwaysOn247", obj.optBoolean("alwaysOn247", true));
                if (obj.has("panelNotification")) ed.putBoolean("panelNotification", obj.optBoolean("panelNotification", true));
                if (obj.has("chatPreview")) ed.putBoolean("chatPreview", obj.optBoolean("chatPreview", true));
                if (obj.has("discreetMode")) ed.putBoolean("discreetMode", obj.optBoolean("discreetMode", false));
                if (obj.has("vibration")) ed.putBoolean("vibration", obj.optBoolean("vibration", true));
                if (obj.has("notifyOnline")) ed.putBoolean("notifyOnline", obj.optBoolean("notifyOnline", true));
                if (obj.has("roomCode")) ed.putString("roomCode", obj.optString("roomCode", ""));
                if (obj.has("guestId")) ed.putString("guestId", obj.optString("guestId", ""));
                if (obj.has("guestName")) ed.putString("guestName", obj.optString("guestName", ""));
                if (obj.has("inActiveChat")) ed.putBoolean("inActiveChat", obj.optBoolean("inActiveChat", false));
                if (obj.has("firestoreProjectId")) ed.putString("firestoreProjectId", obj.optString("firestoreProjectId", ""));
                if (obj.has("firestoreDatabaseId")) ed.putString("firestoreDatabaseId", obj.optString("firestoreDatabaseId", ""));
                if (obj.has("firestoreApiKey")) ed.putString("firestoreApiKey", obj.optString("firestoreApiKey", ""));

                long lastSeenMsgMs = obj.optLong("lastSeenMsgMs", 0L);
                long currentLast = prefs.getLong("lastNotifiedMs", 0L);
                if (lastSeenMsgMs > currentLast) {
                    ed.putLong("lastNotifiedMs", lastSeenMsgMs);
                }

                ed.apply();
                runOnUiThread(() -> syncBackgroundServiceFromPrefs());
            } catch (Exception ignored) {
                // ignore malformed config JSON
            }
        }

        @JavascriptInterface
        public void updateForegroundChatState(boolean inActiveChat, long lastSeenMsgMs) {
            SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
            SharedPreferences.Editor ed = prefs.edit();
            ed.putBoolean("inActiveChat", inActiveChat);
            long currentLast = prefs.getLong("lastNotifiedMs", 0L);
            if (lastSeenMsgMs > currentLast) {
                ed.putLong("lastNotifiedMs", lastSeenMsgMs);
            }
            ed.apply();
        }

        @JavascriptInterface
        public void showNativeNotification(String title, String body, boolean vibration) {
            runOnUiThread(() -> {
                int id = (int) (System.currentTimeMillis() & 0x7FFFFFFF);
                ChatBackgroundService.showPopupNotification(
                    MainActivity.this,
                    title != null && !title.isEmpty() ? title : "Ludo Star",
                    body != null && !body.isEmpty() ? body : "New message",
                    vibration,
                    id
                );
            });
        }
    }
}
