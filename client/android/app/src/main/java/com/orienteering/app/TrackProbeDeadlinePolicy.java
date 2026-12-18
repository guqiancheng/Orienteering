package com.orienteering.app;

/**
 * Pure-Java policy for the 6h auto-stop deadline alarm.
 *
 * Android 12 (API 31) and newer require exact-alarm special access. When that
 * access is missing the probe refuses to start or arm an inexact fallback,
 * because an inexact alarm can be delayed well past the advertised 6h limit.
 */
final class TrackProbeDeadlinePolicy {
    enum Mode {
        EXACT_WAKEUP,
        UNAVAILABLE
    }

    private static final int SCHEDULE_EXACT_ALARM_API = 31;

    private TrackProbeDeadlinePolicy() {}

    static Mode resolveMode(int sdkInt, boolean canScheduleExactAlarms) {
        if (sdkInt >= SCHEDULE_EXACT_ALARM_API && !canScheduleExactAlarms) {
            return Mode.UNAVAILABLE;
        }
        return Mode.EXACT_WAKEUP;
    }

    static boolean isExactWakeupAvailable(int sdkInt, boolean canScheduleExactAlarms) {
        return resolveMode(sdkInt, canScheduleExactAlarms) == Mode.EXACT_WAKEUP;
    }
}
