package com.ludostar.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

public class ChatBackgroundService extends Service {
    public static final String PREFS_NAME = "ludostar_bg_prefs";
    public static final String ACTION_START_OR_SYNC = "com.ludostar.app.ACTION_START_OR_SYNC";
    public static final String ACTION_STOP = "com.ludostar.app.ACTION_STOP";

    private static final String LEGACY_CHANNEL_BG_SERVICE = "ludostar_bg_service";
    private static final String CHANNEL_CHAT_ALERTS = "ludostar_chat_alerts_v3";
    private static final int LEGACY_SERVICE_NOTIF_ID = 7001;
    private static final int POLL_ALARM_REQ_CODE = 7004;
    private static final int JOB_ID = 7005;
    private static final int JOB_ID_ONESHOT = 7006;

    private static final String DEFAULT_PROJECT_ID = "symbolic-concept-x6t0w";
    private static final String DEFAULT_DATABASE_ID = "ai-studio-remixludostar-30495735-3cac-4747-90f8-778416cad215";
    private static final String DEFAULT_API_KEY = "AIzaSyCg5a1kxK-8HP3iDeZ6ctAMKG0cWgjdJuY";

    private ScheduledExecutorService scheduler;
    private static final ExecutorService ONE_SHOT_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final Object POLL_LOCK = new Object();
    private static volatile long lastPollElapsedMs = 0L;
    private static int pollTick = 0;
    private static volatile long quotaBackoffUntilMs = 0L;

    @Override
    public void onCreate() {
        super.onCreate();
        clearLegacyStickyNotification(this);
        ensureAlertChannel(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        clearLegacyStickyNotification(this);
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            cancelBackgroundAlarms(this);
            stopSelf();
            return START_NOT_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (!shouldRunService(prefs)) {
            cancelBackgroundAlarms(this);
            stopSelf();
            return START_NOT_STICKY;
        }

        scheduleBackgroundAlarms(this);
        ensurePollingStarted();
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
            .putBoolean("activityActive", false)
            .putBoolean("inActiveChat", false)
            .putInt("activityPid", 0)
            .commit();

        if (shouldRunService(prefs)) {
            schedulePollAlarm(this, 3_000L);
            scheduleOneShotBackupJob(this, 6_000L);
        }
    }

    @Override
    public void onDestroy() {
        stopPolling();
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (shouldRunService(prefs)) {
            schedulePollAlarm(this, 12_000L);
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    public static boolean shouldRunService(SharedPreferences prefs) {
        boolean enabled = prefs.getBoolean("enabled", false);
        boolean alwaysOn247 = prefs.getBoolean("alwaysOn247", true);
        String roomCode = prefs.getString("roomCode", "");
        return enabled && alwaysOn247 && roomCode != null && roomCode.trim().length() >= 2;
    }

    public static void clearLegacyStickyNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.cancel(LEGACY_SERVICE_NOTIF_ID);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.deleteNotificationChannel(LEGACY_CHANNEL_BG_SERVICE);
            }
        } catch (Exception ignored) {
            // ignore
        }
    }

    public static void scheduleBackgroundAlarms(Context ctx) {
        schedulePollAlarm(ctx, 6_000L);
        schedulePeriodicJob(ctx);
        scheduleOneShotBackupJob(ctx, 10_000L);
    }

    public static void schedulePollAlarm(Context ctx, long delayMs) {
        try {
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            if (!shouldRunService(prefs)) {
                cancelBackgroundAlarms(ctx);
                return;
            }
            Intent pollIntent = new Intent(ctx.getApplicationContext(), ChatPollReceiver.class);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(
                ctx.getApplicationContext(),
                POLL_ALARM_REQ_CODE,
                pollIntent,
                flags
            );
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long triggerAt = SystemClock.elapsedRealtime() + delayMs;
            boolean canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms();
            if (canExact && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else if (canExact) {
                am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            }
        } catch (Exception ignored) {
            // ignore OEM alarm restrictions
        }
    }

    public static void scheduleOneShotBackupJob(Context ctx, long minLatencyMs) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return;
        try {
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            if (!shouldRunService(prefs)) return;
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            ComponentName component = new ComponentName(ctx.getApplicationContext(), NotificationJobService.class);
            long latency = Math.max(5_000L, minLatencyMs);
            JobInfo info = new JobInfo.Builder(JOB_ID_ONESHOT, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setMinimumLatency(latency)
                .setOverrideDeadline(latency + 15_000L)
                .setPersisted(true)
                .build();
            js.schedule(info);
        } catch (Exception ignored) {
            // ignore
        }
    }

    public static void schedulePeriodicJob(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return;
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            ComponentName component = new ComponentName(ctx, NotificationJobService.class);
            JobInfo info = new JobInfo.Builder(JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15L * 60L * 1000L)
                .setPersisted(true)
                .build();
            js.schedule(info);
        } catch (Exception ignored) {
            // ignore
        }
    }

    public static void cancelBackgroundAlarms(Context ctx) {
        try {
            Intent pollIntent = new Intent(ctx.getApplicationContext(), ChatPollReceiver.class);
            int flags = PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(
                ctx.getApplicationContext(),
                POLL_ALARM_REQ_CODE,
                pollIntent,
                flags
            );
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am != null && pi != null) {
                am.cancel(pi);
                pi.cancel();
            }
        } catch (Exception ignored) {
            // ignore
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            try {
                JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
                if (js != null) {
                    js.cancel(JOB_ID);
                    js.cancel(JOB_ID_ONESHOT);
                }
            } catch (Exception ignored) {
                // ignore
            }
        }
    }

    public static void pollNowAsync(Context ctx, Runnable onComplete) {
        Context appCtx = ctx.getApplicationContext();
        PowerManager.WakeLock heldLock = null;
        try {
            PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                heldLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LudoStar:BgPollWake");
                heldLock.setReferenceCounted(false);
                heldLock.acquire(15_000L);
            }
        } catch (Exception ignored) {
            heldLock = null;
        }
        final PowerManager.WakeLock wakeLock = heldLock;
        ONE_SHOT_EXECUTOR.execute(() -> {
            try {
                pollOnceForContext(appCtx, false);
            } catch (Exception ignored) {
                // keep quiet
            } finally {
                if (wakeLock != null) {
                    try {
                        if (wakeLock.isHeld()) wakeLock.release();
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
                if (onComplete != null) {
                    onComplete.run();
                }
            }
        });
    }

    private static Uri getNotificationSoundUri(Context ctx) {
        return Uri.parse(
            ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + ctx.getPackageName() + "/" + R.raw.meow_notif
        );
    }

    private static void ensureAlertChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        nm.deleteNotificationChannel("ludostar_chat_alerts_v2");
        if (nm.getNotificationChannel(CHANNEL_CHAT_ALERTS) != null) return;

        Uri soundUri = getNotificationSoundUri(ctx);
        AudioAttributes audioAttr = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        NotificationChannel alertChannel = new NotificationChannel(
            CHANNEL_CHAT_ALERTS,
            "Chat Messages & Alerts",
            NotificationManager.IMPORTANCE_HIGH
        );
        alertChannel.setDescription("Shows incoming message popups and notification panel alerts");
        alertChannel.enableLights(true);
        alertChannel.enableVibration(true);
        alertChannel.setVibrationPattern(new long[]{0L, 160L, 80L, 160L});
        alertChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        alertChannel.setShowBadge(true);
        alertChannel.setSound(soundUri, audioAttr);
        nm.createNotificationChannel(alertChannel);
    }

    private synchronized void ensurePollingStarted() {
        if (scheduler != null && !scheduler.isShutdown()) {
            return;
        }
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleWithFixedDelay(this::pollOnceSafe, 1L, 5L, TimeUnit.SECONDS);
    }

    private synchronized void stopPolling() {
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
    }

    private void pollOnceSafe() {
        try {
            pollOnceForContext(this, false);
        } catch (Exception ignored) {
            // Never crash background poller on transient errors
        }
    }

    private static void pollOnceForContext(Context ctx, boolean forceOnlinePoll) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (!shouldRunService(prefs)) {
            cancelBackgroundAlarms(ctx);
            return;
        }

        long now = System.currentTimeMillis();
        if (now < quotaBackoffUntilMs) {
            return;
        }

        boolean activityActive = prefs.getBoolean("activityActive", false);
        boolean inActiveChat = prefs.getBoolean("inActiveChat", false);
        int savedPid = prefs.getInt("activityPid", 0);
        boolean sameProcess = savedPid != 0 && savedPid == android.os.Process.myPid();
        boolean activelyViewingChat = sameProcess && activityActive && inActiveChat;
        // Foreground WebView onSnapshot already handles real-time alerts while active inside chat
        if (activelyViewingChat) {
            return;
        }

        long elapsed = SystemClock.elapsedRealtime();
        synchronized (POLL_LOCK) {
            if (lastPollElapsedMs > 0L && (elapsed - lastPollElapsedMs) < 3_500L) {
                return;
            }
            lastPollElapsedMs = elapsed;
        }

        String roomCode = prefs.getString("roomCode", "").trim();
        String guestId = prefs.getString("guestId", "").trim();
        String projectId = prefs.getString("firestoreProjectId", DEFAULT_PROJECT_ID);
        String databaseId = prefs.getString("firestoreDatabaseId", DEFAULT_DATABASE_ID);
        String apiKey = prefs.getString("firestoreApiKey", DEFAULT_API_KEY);
        if (roomCode.isEmpty() || apiKey.isEmpty()) return;

        long lastNotifiedMs = prefs.getLong("lastNotifiedMs", 0L);
        if (lastNotifiedMs <= 0L) {
            lastNotifiedMs = now;
            prefs.edit().putLong("lastNotifiedMs", lastNotifiedMs).apply();
        }
        // Include a 2-minute overlap window so minor phone clock skew never skips incoming messages
        long sinceMs = Math.max(0L, lastNotifiedMs - 120_000L);

        boolean panelNotification = prefs.getBoolean("panelNotification", true);
        boolean chatPreview = prefs.getBoolean("chatPreview", true);
        boolean discreetMode = prefs.getBoolean("discreetMode", false);
        boolean vibration = prefs.getBoolean("vibration", true);
        boolean notifyOnline = prefs.getBoolean("notifyOnline", true);

        // 1. Poll strictly newer messages from Firestore REST API (every 5s while service runs, or on alarm wake)
        pollMessages(
            ctx,
            prefs,
            projectId,
            databaseId,
            apiKey,
            roomCode,
            guestId,
            sinceMs,
            lastNotifiedMs,
            false,
            panelNotification,
            chatPreview,
            discreetMode,
            vibration
        );

        // 2. Poll partner online presence every 3rd wake (~24s in background)
        pollTick++;
        if (notifyOnline && panelNotification && (forceOnlinePoll || pollTick % 3 == 0)) {
            pollMembersOnline(
                ctx,
                prefs,
                projectId,
                databaseId,
                apiKey,
                roomCode,
                guestId,
                false,
                discreetMode,
                vibration
            );
        }
    }

    private static void pollMessages(
        Context ctx,
        SharedPreferences prefs,
        String projectId,
        String databaseId,
        String apiKey,
        String roomCode,
        String guestId,
        long sinceMs,
        long lastNotifiedMs,
        boolean activelyViewingChat,
        boolean panelNotification,
        boolean chatPreview,
        boolean discreetMode,
        boolean vibration
    ) {
        HttpURLConnection conn = null;
        try {
            String encodedRoom = URLEncoder.encode(roomCode, "UTF-8");
            String encodedKey = URLEncoder.encode(apiKey, "UTF-8");
            String endpoint =
                "https://firestore.googleapis.com/v1/projects/" + projectId
                    + "/databases/" + databaseId
                    + "/documents/channels/" + encodedRoom
                    + ":runQuery?key=" + encodedKey;

            JSONObject queryBody = new JSONObject();
            JSONObject structuredQuery = new JSONObject();
            structuredQuery.put(
                "from",
                new JSONArray().put(new JSONObject().put("collectionId", "messages"))
            );
            structuredQuery.put(
                "where",
                new JSONObject().put(
                    "fieldFilter",
                    new JSONObject()
                        .put("field", new JSONObject().put("fieldPath", "createdAtMs"))
                        .put("op", "GREATER_THAN")
                        .put("value", new JSONObject().put("integerValue", String.valueOf(sinceMs)))
                )
            );
            structuredQuery.put(
                "orderBy",
                new JSONArray().put(
                    new JSONObject()
                        .put("field", new JSONObject().put("fieldPath", "createdAtMs"))
                        .put("direction", "ASCENDING")
                )
            );
            structuredQuery.put("limit", 12);
            queryBody.put("structuredQuery", structuredQuery);

            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");

            byte[] outBytes = queryBody.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(outBytes);
            }

            int status = conn.getResponseCode();
            if (status == 429 || status == 403) {
                markBgQuotaExhaustedToday(prefs);
                quotaBackoffUntilMs = System.currentTimeMillis() + (15L * 60L * 1000L);
                return;
            }
            if (status < 200 || status >= 300) {
                recordBgReadUnits(prefs, 1);
                return;
            }

            String rawJson = readStream(conn.getInputStream());
            JSONArray results = new JSONArray(rawJson);

            int readUnits = 0;
            Set<String> notifiedIds = loadNotifiedIds(prefs);
            long newestMs = lastNotifiedMs;
            boolean idsChanged = false;

            for (int i = 0; i < results.length(); i++) {
                JSONObject row = results.optJSONObject(i);
                if (row == null) continue;
                JSONObject doc = row.optJSONObject("document");
                if (doc == null) continue;
                readUnits += Math.max(1, (int) Math.ceil(doc.toString().length() / 4096.0));
                JSONObject fields = doc.optJSONObject("fields");
                if (fields == null) continue;

                String msgId = getStringField(fields, "id");
                String senderId = getStringField(fields, "senderId");
                String senderName = getStringField(fields, "senderName");
                if (senderName.isEmpty()) senderName = "Friend";
                String msgType = getStringField(fields, "type");
                if (msgType.isEmpty()) msgType = "text";
                String text = getStringField(fields, "text");
                String caption = getStringField(fields, "caption");
                long durationSec = getLongField(fields, "durationSec");
                long createdAtMs = getLongField(fields, "createdAtMs");

                if (createdAtMs > newestMs) {
                    newestMs = createdAtMs;
                }
                if (msgId.isEmpty() || notifiedIds.contains(msgId)) {
                    continue;
                }

                notifiedIds.add(msgId);
                idsChanged = true;

                if (!guestId.isEmpty() && senderId.equals(guestId)) {
                    continue;
                }
                if (activelyViewingChat || !panelNotification) {
                    continue;
                }

                String title;
                String body;
                if (discreetMode) {
                    title = "Ludo Star";
                    body = "Your bonus turn is ready! Tap to play.";
                } else {
                    title = senderName;
                    if (!chatPreview) {
                        if ("voice".equals(msgType)) {
                            body = "Sent a voice message";
                        } else if ("photo".equals(msgType) || "video".equals(msgType)) {
                            body = "Sent a " + msgType + " snap";
                        } else {
                            body = "New message (preview hidden)";
                        }
                    } else if ("voice".equals(msgType)) {
                        body = durationSec > 0
                            ? "Voice message (" + durationSec + "s)"
                            : "Sent a voice message";
                    } else if ("photo".equals(msgType)) {
                        body = !caption.isEmpty() ? "Photo: " + caption : "Sent a photo";
                    } else if ("video".equals(msgType)) {
                        body = !caption.isEmpty() ? "Video: " + caption : "Sent a video";
                    } else {
                        body = !text.isEmpty() ? text : "Sent a message";
                    }
                }

                int notifId = 8000 + Math.abs(msgId.hashCode() % 100000);
                showPopupNotification(ctx, title, body, vibration, notifId);
            }

            if (newestMs > lastNotifiedMs || idsChanged) {
                saveNotifiedState(prefs, newestMs, notifiedIds);
            }
            recordBgReadUnits(prefs, Math.max(1, readUnits));
        } catch (Exception ignored) {
            // Keep polling quietly on offline/network interruptions
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void pollMembersOnline(
        Context ctx,
        SharedPreferences prefs,
        String projectId,
        String databaseId,
        String apiKey,
        String roomCode,
        String guestId,
        boolean activelyViewingChat,
        boolean discreetMode,
        boolean vibration
    ) {
        HttpURLConnection conn = null;
        try {
            String encodedRoom = URLEncoder.encode(roomCode, "UTF-8");
            String encodedKey = URLEncoder.encode(apiKey, "UTF-8");
            String endpoint =
                "https://firestore.googleapis.com/v1/projects/" + projectId
                    + "/databases/" + databaseId
                    + "/documents/channels/" + encodedRoom
                    + "/members?pageSize=3&key=" + encodedKey;

            conn = (HttpURLConnection) new URL(endpoint).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);

            int status = conn.getResponseCode();
            if (status == 429 || status == 403) {
                markBgQuotaExhaustedToday(prefs);
                quotaBackoffUntilMs = System.currentTimeMillis() + (15L * 60L * 1000L);
                return;
            }
            if (status < 200 || status >= 300) {
                recordBgReadUnits(prefs, 1);
                return;
            }

            JSONObject res = new JSONObject(readStream(conn.getInputStream()));
            JSONArray docs = res.optJSONArray("documents");
            if (docs == null) {
                recordBgReadUnits(prefs, 1);
                return;
            }
            recordBgReadUnits(prefs, Math.max(1, docs.length()));

            boolean initialized = prefs.getBoolean("membersOnlineInitialized", false);
            JSONObject cachedMap;
            try {
                cachedMap = new JSONObject(prefs.getString("memberOnlineMap", "{}"));
            } catch (Exception e) {
                cachedMap = new JSONObject();
            }

            for (int i = 0; i < docs.length(); i++) {
                JSONObject doc = docs.optJSONObject(i);
                if (doc == null) continue;
                JSONObject fields = doc.optJSONObject("fields");
                if (fields == null) continue;

                String memberId = getStringField(fields, "id");
                String memberName = getStringField(fields, "guestName");
                if (memberName.isEmpty()) memberName = "Friend";
                boolean isOnline = getBoolField(fields, "online");

                if (memberId.isEmpty() || memberId.equals(guestId)) continue;

                boolean hadPrev = cachedMap.has(memberId);
                boolean prev = cachedMap.optBoolean(memberId, false);
                cachedMap.put(memberId, isOnline);

                if (initialized && hadPrev && !prev && isOnline && !activelyViewingChat) {
                    int notifId = 9000 + Math.abs(memberId.hashCode() % 10000);
                    showPopupNotification(
                        ctx,
                        discreetMode ? "Ludo Star" : memberName,
                        discreetMode ? "Your match room is ready!" : "Came online in chat",
                        vibration,
                        notifId
                    );
                }
            }

            prefs.edit()
                .putBoolean("membersOnlineInitialized", true)
                .putString("memberOnlineMap", cachedMap.toString())
                .apply();
        } catch (Exception ignored) {
            // ignore
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void showPopupNotification(
        Context ctx,
        String title,
        String body,
        boolean vibration,
        int notifId
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                return;
            }
        }

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        ensureAlertChannel(ctx);
        Uri soundUri = getNotificationSoundUri(ctx);

        Intent launchIntent = new Intent(ctx, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            ctx,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Bitmap largeIcon = null;
        try {
            largeIcon = BitmapFactory.decodeResource(ctx.getResources(), R.mipmap.ic_launcher);
        } catch (Exception ignored) {
            // optional
        }

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_CHAT_ALERTS)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(Notification.DEFAULT_LIGHTS)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setSound(soundUri);

        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        if (vibration) {
            builder.setVibrate(new long[]{0L, 160L, 80L, 160L});
        } else {
            builder.setVibrate(new long[]{0L});
        }

        nm.notify(notifId, builder.build());

        // Briefly light up locked screen so incoming message alerts appear immediately even while locked
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null && !pm.isInteractive()) {
                @SuppressWarnings("deprecation")
                PowerManager.WakeLock screenLock = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                        | PowerManager.ACQUIRE_CAUSES_WAKEUP
                        | PowerManager.ON_AFTER_RELEASE,
                    "LudoStar:NotifWake"
                );
                screenLock.setReferenceCounted(false);
                screenLock.acquire(3500L);
            }
        } catch (Exception ignored) {
            // ignore on restricted OEM builds
        }
    }

    public static void mergeKnownMessageIds(SharedPreferences prefs, JSONArray idsArray) {
        if (idsArray == null || idsArray.length() == 0) return;
        Set<String> set = loadNotifiedIds(prefs);
        boolean changed = false;
        for (int i = 0; i < idsArray.length(); i++) {
            String id = idsArray.optString(i, "").trim();
            if (!id.isEmpty() && set.add(id)) {
                changed = true;
            }
        }
        if (changed) {
            saveNotifiedIdsOnly(prefs, set);
        }
    }

    private static Set<String> loadNotifiedIds(SharedPreferences prefs) {
        Set<String> set = new LinkedHashSet<>();
        String raw = prefs.getString("notifiedIds", "");
        if (raw != null && !raw.isEmpty()) {
            for (String part : raw.split(",")) {
                if (!part.isEmpty()) set.add(part);
            }
        }
        return set;
    }

    private static void saveNotifiedIdsOnly(SharedPreferences prefs, Set<String> ids) {
        List<String> list = new ArrayList<>(ids);
        if (list.size() > 120) {
            list = list.subList(list.size() - 120, list.size());
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(list.get(i));
        }
        prefs.edit().putString("notifiedIds", sb.toString()).apply();
    }

    private static void saveNotifiedState(SharedPreferences prefs, long newestMs, Set<String> ids) {
        List<String> list = new ArrayList<>(ids);
        if (list.size() > 120) {
            list = list.subList(list.size() - 120, list.size());
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(list.get(i));
        }
        prefs.edit()
            .putLong("lastNotifiedMs", newestMs)
            .putString("notifiedIds", sb.toString())
            .apply();
    }

    private static String getStringField(JSONObject fields, String key) {
        JSONObject obj = fields.optJSONObject(key);
        return obj != null ? obj.optString("stringValue", "") : "";
    }

    private static long getLongField(JSONObject fields, String key) {
        JSONObject obj = fields.optJSONObject(key);
        if (obj == null) return 0L;
        String val = obj.optString("integerValue", "");
        if (!val.isEmpty()) {
            try {
                return Long.parseLong(val);
            } catch (Exception ignored) {
                return 0L;
            }
        }
        if (obj.has("doubleValue")) {
            return (long) obj.optDouble("doubleValue", 0.0);
        }
        return 0L;
    }

    private static boolean getBoolField(JSONObject fields, String key) {
        JSONObject obj = fields.optJSONObject(key);
        return obj != null && obj.optBoolean("booleanValue", false);
    }

    public static String getCurrentPacificDateKey() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("America/Los_Angeles"));
        return sdf.format(new Date());
    }

    private static void recordBgReadUnits(SharedPreferences prefs, int units) {
        if (units <= 0) return;
        String today = getCurrentPacificDateKey();
        String storedDate = prefs.getString("bgQuotaPtDate", "");
        int current = today.equals(storedDate) ? prefs.getInt("bgReadUnitsToday", 0) : 0;
        boolean exhausted = today.equals(storedDate) && prefs.getBoolean("bgQuotaExhaustedToday", false);
        prefs.edit()
            .putString("bgQuotaPtDate", today)
            .putInt("bgReadUnitsToday", current + units)
            .putBoolean("bgQuotaExhaustedToday", exhausted)
            .apply();
    }

    private static void markBgQuotaExhaustedToday(SharedPreferences prefs) {
        String today = getCurrentPacificDateKey();
        String storedDate = prefs.getString("bgQuotaPtDate", "");
        int current = today.equals(storedDate) ? prefs.getInt("bgReadUnitsToday", 0) : 0;
        prefs.edit()
            .putString("bgQuotaPtDate", today)
            .putInt("bgReadUnitsToday", current)
            .putBoolean("bgQuotaExhaustedToday", true)
            .apply();
    }

    private static String readStream(InputStream is) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
        }
        return sb.toString();
    }
}
