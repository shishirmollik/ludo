package com.ludostar.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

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

        ChatBackgroundService.schedulePollAlarm(context, 8_000L);
        PendingResult pendingResult = goAsync();
        ChatBackgroundService.pollNowAsync(context, pendingResult::finish);
    }
}
