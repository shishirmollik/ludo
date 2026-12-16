package com.ludostar.app;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.SharedPreferences;

public class NotificationJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        ChatBackgroundService.clearLegacyStickyNotification(this);
        SharedPreferences prefs = getSharedPreferences(
            ChatBackgroundService.PREFS_NAME,
            MODE_PRIVATE
        );
        if (!ChatBackgroundService.shouldRunService(prefs)) {
            ChatBackgroundService.cancelBackgroundAlarms(this);
            return false;
        }
        ChatBackgroundService.schedulePollAlarm(this, 6_000L);
        ChatBackgroundService.scheduleOneShotBackupJob(this, 12_000L);
        ChatBackgroundService.pollNowAsync(this, () -> jobFinished(params, false));
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
