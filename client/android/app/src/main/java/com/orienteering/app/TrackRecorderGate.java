package com.orienteering.app;

/**
 * Pure start preconditions for the Android 14 foreground track probe.
 *
 * Kept free of Android imports so the PC JVM tests can exercise every branch
 * (visible Activity, fine-vs-coarse location, notification permission) directly.
 */
final class TrackRecorderGate {
    static final String REASON_ACTIVITY_NOT_VISIBLE = "ACTIVITY_NOT_VISIBLE";
    static final String REASON_FINE_LOCATION_REQUIRED = "FINE_LOCATION_REQUIRED";
    static final String REASON_COARSE_ONLY_REJECTED = "COARSE_ONLY_REJECTED";
    static final String REASON_NOTIFICATION_PERMISSION_REQUIRED = "NOTIFICATION_PERMISSION_REQUIRED";
    static final String REASON_EXACT_ALARM_PERMISSION_REQUIRED = "EXACT_ALARM_PERMISSION_REQUIRED";

    private static final int POST_NOTIFICATIONS_RUNTIME_API = 33;

    private TrackRecorderGate() {}

    /**
     * Returns {@code null} only when every start prerequisite is satisfied. A
     * COARSE-only grant is deliberately reported separately so callers cannot
     * accidentally treat it as sufficient for a location foreground service.
     */
    static String checkStart(
        boolean activityVisible,
        boolean hasFinePermission,
        boolean hasCoarsePermission,
        boolean notificationsGranted,
        boolean exactAlarmAvailable
    ) {
        if (!activityVisible) {
            return REASON_ACTIVITY_NOT_VISIBLE;
        }
        if (!hasFinePermission) {
            return hasCoarsePermission
                ? REASON_COARSE_ONLY_REJECTED
                : REASON_FINE_LOCATION_REQUIRED;
        }
        if (!notificationsGranted) {
            return REASON_NOTIFICATION_PERMISSION_REQUIRED;
        }
        if (!exactAlarmAvailable) {
            return REASON_EXACT_ALARM_PERMISSION_REQUIRED;
        }
        return null;
    }

    /**
     * POST_NOTIFICATIONS is a runtime permission starting with Android 13
     * (API 33). Older releases grant the declared permission at install time.
     */
    static boolean isNotificationPermissionGranted(int sdkInt, boolean runtimeGranted) {
        return sdkInt < POST_NOTIFICATIONS_RUNTIME_API || runtimeGranted;
    }
}
