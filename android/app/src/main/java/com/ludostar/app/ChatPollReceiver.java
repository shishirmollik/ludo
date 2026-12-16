package com.ludostar.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import java.util.concurrent.atomic.AtomicBoolean;

public class ChatPollReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null) return;
        ChatBackgroundService.clearLegacyStickyNotification(context);
        SharedPreferences prefs = context.getSharedPreferences(
            ChatBackgroundService.PREFS_NAME,
            Context.MODE_PRIVATE
        );
        if (!ChatBackgroundService.shouldRunService(prefs)) {
            ChatBackgroundService.cancelBackgroundAlarms(context);
            return;
        }

        ChatBackgroundService.schedulePollAlarm(context, 6_000L);
        ChatBackgroundService.scheduleOneShotBackupJob(context, 12_000L);

        final PendingResult pendingResult = goAsync();
        final AtomicBoolean finished = new AtomicBoolean(false);
        final Runnable complete = () -> {
            if (finished.compareAndSet(false, true)) {
                try {
                    pendingResult.finish();
                } catch (Exception ignored) {
                    // ignore if already finished
                }
            }
        };

        new Handler(Looper.getMainLooper()).postDelayed(complete, 8_500L);
        ChatBackgroundService.pollNowAsync(context, complete);
    }
}
