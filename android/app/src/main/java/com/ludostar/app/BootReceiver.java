package com.ludostar.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import androidx.core.content.ContextCompat;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
            && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }

        SharedPreferences prefs = context.getSharedPreferences(
            ChatBackgroundService.PREFS_NAME,
            Context.MODE_PRIVATE
        );
        if (ChatBackgroundService.shouldRunService(prefs)) {
            try {
                Intent serviceIntent = new Intent(context, ChatBackgroundService.class);
                serviceIntent.setAction(ChatBackgroundService.ACTION_START_OR_SYNC);
                ContextCompat.startForegroundService(context, serviceIntent);
            } catch (Exception ignored) {
                // ignore boot start failures on strict OEM restrictions
            }
        }
    }
}
