package com.ludostar.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int REQ_NOTIF_PERM = 1001;
    private static final int REQ_STORAGE_PERM = 1002;
    private boolean pendingBatteryPrompt = false;
    private boolean pendingExactAlarmPrompt = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ChatBackgroundService.clearLegacyStickyNotification(this);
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
        prefs.edit()
            .putBoolean("activityActive", true)
            .putInt("activityPid", android.os.Process.myPid())
            .commit();
        syncBackgroundServiceFromPrefs();
        if (pendingExactAlarmPrompt) {
            pendingExactAlarmPrompt = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !checkExactAlarmAllowed()) {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                    intent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception ignored) {
                    // ignore
                }
            }
        }
    }

    @Override
    public void onPause() {
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
            .putBoolean("activityActive", false)
            .putBoolean("inActiveChat", false)
            .commit();
        if (ChatBackgroundService.shouldRunService(prefs)) {
            ChatBackgroundService.schedulePollAlarm(this, 4_000L);
            ChatBackgroundService.scheduleOneShotBackupJob(this, 8_000L);
        }
        super.onPause();
    }

    @Override
    public void onStop() {
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
            .putBoolean("activityActive", false)
            .putBoolean("inActiveChat", false)
            .commit();
        if (ChatBackgroundService.shouldRunService(prefs)) {
            ChatBackgroundService.schedulePollAlarm(this, 3_500L);
            ChatBackgroundService.scheduleOneShotBackupJob(this, 7_000L);
        }
        super.onStop();
    }

    @Override
    public void onDestroy() {
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
            .putBoolean("activityActive", false)
            .putBoolean("inActiveChat", false)
            .putInt("activityPid", 0)
            .commit();
        if (ChatBackgroundService.shouldRunService(prefs)) {
            ChatBackgroundService.schedulePollAlarm(this, 3_000L);
            ChatBackgroundService.scheduleOneShotBackupJob(this, 6_000L);
        }
        super.onDestroy();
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

    private boolean checkExactAlarmAllowed() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    @SuppressLint("BatteryLife")
    private void openBatteryOptimizationPrompt() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !checkBatteryOptimizationIgnored()) {
            try {
                pendingExactAlarmPrompt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !checkExactAlarmAllowed();
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(intent);
                return;
            } catch (Exception ignored) {
                pendingExactAlarmPrompt = false;
                // Fallback safely on OEM ROMs without standard battery dialog
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !checkExactAlarmAllowed()) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                intent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(intent);
            } catch (Exception ignored) {
                // ignore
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
        ChatBackgroundService.clearLegacyStickyNotification(this);
        SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
        try {
            Intent serviceIntent = new Intent(this, ChatBackgroundService.class);
            if (ChatBackgroundService.shouldRunService(prefs)) {
                ChatBackgroundService.scheduleBackgroundAlarms(this);
                if (prefs.getBoolean("activityActive", false)) {
                    serviceIntent.setAction(ChatBackgroundService.ACTION_START_OR_SYNC);
                    startService(serviceIntent);
                }
            } else {
                ChatBackgroundService.cancelBackgroundAlarms(this);
                serviceIntent.setAction(ChatBackgroundService.ACTION_STOP);
                stopService(serviceIntent);
            }
        } catch (Exception ignored) {
            // Background alarms remain scheduled even if OEM restricts background startService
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
        public boolean isExactAlarmAllowed() {
            return checkExactAlarmAllowed();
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
                if (obj.has("roomCode")) {
                    String nextRoom = obj.optString("roomCode", "").trim().toUpperCase(java.util.Locale.US);
                    if (!nextRoom.isEmpty() || obj.optBoolean("explicitClearRoom", false)) {
                        ed.putString("roomCode", nextRoom);
                    }
                }
                if (obj.has("guestId")) ed.putString("guestId", obj.optString("guestId", ""));
                if (obj.has("guestName")) ed.putString("guestName", obj.optString("guestName", ""));
                if (obj.has("inActiveChat")) {
                    boolean activeNow = prefs.getBoolean("activityActive", false);
                    ed.putBoolean("inActiveChat", activeNow && obj.optBoolean("inActiveChat", false));
                }
                if (obj.has("firestoreProjectId")) ed.putString("firestoreProjectId", obj.optString("firestoreProjectId", ""));
                if (obj.has("firestoreDatabaseId")) ed.putString("firestoreDatabaseId", obj.optString("firestoreDatabaseId", ""));
                if (obj.has("firestoreApiKey")) ed.putString("firestoreApiKey", obj.optString("firestoreApiKey", ""));

                long lastSeenMsgMs = obj.optLong("lastSeenMsgMs", 0L);
                long currentLast = prefs.getLong("lastNotifiedMs", 0L);
                if (lastSeenMsgMs > currentLast) {
                    ed.putLong("lastNotifiedMs", lastSeenMsgMs);
                    ed.putBoolean("msgBaselineDone", true);
                }

                ed.commit();
                if (obj.has("recentMsgIds")) {
                    ChatBackgroundService.mergeKnownMessageIds(prefs, obj.optJSONArray("recentMsgIds"));
                }
                runOnUiThread(() -> syncBackgroundServiceFromPrefs());
            } catch (Exception ignored) {
                // ignore malformed config JSON
            }
        }

        @JavascriptInterface
        public void updateForegroundChatState(boolean inActiveChat, long lastSeenMsgMs) {
            SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
            boolean activeNow = prefs.getBoolean("activityActive", false);
            SharedPreferences.Editor ed = prefs.edit();
            ed.putBoolean("inActiveChat", activeNow && inActiveChat);
            long currentLast = prefs.getLong("lastNotifiedMs", 0L);
            if (lastSeenMsgMs > currentLast) {
                ed.putLong("lastNotifiedMs", lastSeenMsgMs);
            }
            ed.apply();
        }

        @JavascriptInterface
        public void syncKnownMessageIds(String jsonIdsArray) {
            if (jsonIdsArray == null || jsonIdsArray.isEmpty()) return;
            try {
                SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
                ChatBackgroundService.mergeKnownMessageIds(prefs, new org.json.JSONArray(jsonIdsArray));
            } catch (Exception ignored) {
                // ignore malformed JSON
            }
        }

        @JavascriptInterface
        public int getBackgroundReadUnitsToday(String ptDate) {
            SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
            String targetDate = (ptDate != null && !ptDate.trim().isEmpty())
                ? ptDate.trim()
                : ChatBackgroundService.getCurrentPacificDateKey();
            String storedDate = prefs.getString("bgQuotaPtDate", "");
            if (!targetDate.equals(storedDate)) {
                return 0;
            }
            return Math.max(0, prefs.getInt("bgReadUnitsToday", 0));
        }

        @JavascriptInterface
        public boolean isBackgroundQuotaExhaustedToday(String ptDate) {
            SharedPreferences prefs = getSharedPreferences(ChatBackgroundService.PREFS_NAME, MODE_PRIVATE);
            String targetDate = (ptDate != null && !ptDate.trim().isEmpty())
                ? ptDate.trim()
                : ChatBackgroundService.getCurrentPacificDateKey();
            String storedDate = prefs.getString("bgQuotaPtDate", "");
            return targetDate.equals(storedDate) && prefs.getBoolean("bgQuotaExhaustedToday", false);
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

        private final Map<String, ByteArrayOutputStream> pendingSaves = new ConcurrentHashMap<>();

        @JavascriptInterface
        public void beginMediaSave(String saveId) {
            if (saveId == null || saveId.isEmpty()) return;
            if (pendingSaves.size() > 6) {
                pendingSaves.clear();
            }
            pendingSaves.put(saveId, new ByteArrayOutputStream());
        }

        @JavascriptInterface
        public boolean appendMediaSaveChunk(String saveId, String base64Chunk) {
            if (saveId == null || base64Chunk == null) return false;
            ByteArrayOutputStream baos = pendingSaves.get(saveId);
            if (baos == null) return false;
            try {
                byte[] decoded = Base64.decode(base64Chunk, Base64.DEFAULT);
                baos.write(decoded);
                return true;
            } catch (Exception e) {
                pendingSaves.remove(saveId);
                return false;
            }
        }

        @JavascriptInterface
        public void cancelMediaSave(String saveId) {
            if (saveId != null) {
                pendingSaves.remove(saveId);
            }
        }

        @JavascriptInterface
        public String finishMediaSave(String saveId, String fileName, String mimeType) {
            if (saveId == null) return "ERROR:Invalid save ID";
            ByteArrayOutputStream baos = pendingSaves.remove(saveId);
            if (baos == null || baos.size() == 0) {
                return "ERROR:Empty media file";
            }

            byte[] bytes = baos.toByteArray();
            String safeName = (fileName != null && !fileName.trim().isEmpty())
                ? fileName.trim().replaceAll("[^a-zA-Z0-9._-]", "_")
                : ("ludostar_" + System.currentTimeMillis() + ".bin");
            String cleanMime = (mimeType != null && !mimeType.trim().isEmpty())
                ? mimeType.split(";")[0].trim().toLowerCase()
                : "application/octet-stream";

            boolean isImage = cleanMime.startsWith("image/");
            boolean isVideo = cleanMime.startsWith("video/");

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, cleanMime);
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);

                    Uri collection;
                    String locationLabel;
                    if (isImage) {
                        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/LudoStar");
                        collection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                        locationLabel = "Gallery (Pictures/LudoStar)";
                    } else if (isVideo) {
                        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/LudoStar");
                        collection = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                        locationLabel = "Gallery (Movies/LudoStar)";
                    } else {
                        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LudoStar");
                        collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                        locationLabel = "Downloads/LudoStar";
                    }

                    Uri itemUri = resolver.insert(collection, values);
                    if (itemUri == null) {
                        return "ERROR:Could not create file in storage";
                    }

                    try (OutputStream os = resolver.openOutputStream(itemUri)) {
                        if (os == null) {
                            resolver.delete(itemUri, null, null);
                            return "ERROR:Could not open output stream";
                        }
                        os.write(bytes);
                        os.flush();
                    }

                    values.clear();
                    values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(itemUri, values, null, null);

                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Saved to " + locationLabel,
                        Toast.LENGTH_SHORT
                    ).show());
                    return "OK:" + locationLabel;
                } else {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                        != PackageManager.PERMISSION_GRANTED) {
                        runOnUiThread(() -> ActivityCompat.requestPermissions(
                            MainActivity.this,
                            new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                            REQ_STORAGE_PERM
                        ));
                        return "ERROR:Allow Storage permission and tap Download again";
                    }

                    String dirType = isImage
                        ? Environment.DIRECTORY_PICTURES
                        : isVideo
                        ? Environment.DIRECTORY_MOVIES
                        : Environment.DIRECTORY_DOWNLOADS;
                    File baseDir = Environment.getExternalStoragePublicDirectory(dirType);
                    File targetDir = new File(baseDir, "LudoStar");
                    if (!targetDir.exists() && !targetDir.mkdirs()) {
                        targetDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                        if (!targetDir.exists()) targetDir.mkdirs();
                    }

                    File outFile = new File(targetDir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }

                    MediaScannerConnection.scanFile(
                        MainActivity.this,
                        new String[]{outFile.getAbsolutePath()},
                        new String[]{cleanMime},
                        null
                    );

                    String locationLabel = (isImage || isVideo) ? "Gallery" : "Downloads";
                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Saved to " + locationLabel,
                        Toast.LENGTH_SHORT
                    ).show());
                    return "OK:" + locationLabel;
                }
            } catch (Exception e) {
                return "ERROR:" + (e.getMessage() != null ? e.getMessage() : "Save failed");
            }
        }
    }
}
