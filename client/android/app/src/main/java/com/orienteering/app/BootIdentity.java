package com.orienteering.app;

import android.content.ContentResolver;
import android.content.Context;
import android.os.SystemClock;
import android.provider.Settings;
import java.io.BufferedReader;
import java.io.FileReader;

/**
 * Resolves an identifier that stays stable for every process restart inside the
 * same Android boot cycle and changes after a reboot, so the race engine can
 * detect cross-boot timing and leave it to manual clock review.
 *
 * Sources are tried in order:
 * 1. {@code Settings.Global.BOOT_COUNT} (no permission required on stock Android).
 * 2. {@code btime} in {@code /proc/stat} (Unix boot time, unaffected by wall-clock changes).
 * 3. A coarse boot epoch derived from wall clock minus elapsed realtime.
 *
 * The derived fallback is intentionally coarse: a slightly wrong identity only
 * routes a run into review, while a missing identity could hide a real anomaly.
 */
final class BootIdentity {
    private static final String PROC_STAT_PATH = "/proc/stat";
    private static final long FALLBACK_BUCKET_MS = 10 * 60 * 1000L;

    private static volatile String cachedBootId;

    private BootIdentity() {}

    static String getBootId(Context context) {
        String cached = cachedBootId;
        if (cached != null) {
            return cached;
        }
        synchronized (BootIdentity.class) {
            if (cachedBootId == null) {
                String bootCount = readBootCount(context);
                Long bootTimeSeconds = readBootTimeSeconds();
                cachedBootId = composeBootId(
                    bootCount,
                    bootTimeSeconds,
                    System.currentTimeMillis(),
                    SystemClock.elapsedRealtime()
                );
            }
            return cachedBootId;
        }
    }

    /**
     * Pure composition kept package-private so the JVM unit test can exercise it
     * without an Android runtime.
     */
    static String composeBootId(
        String bootCountValue,
        Long bootTimeSeconds,
        long wallClockMs,
        long elapsedRealtimeMs
    ) {
        if (bootCountValue != null) {
            try {
                long count = Long.parseLong(bootCountValue.trim());
                // Some devices report 0 for the first boot; treat that as unusable
                // because it cannot distinguish later reboots.
                if (count > 0L) {
                    return "bc-" + count;
                }
            } catch (NumberFormatException ignored) {
                // Fall through to the next source.
            }
        }
        if (bootTimeSeconds != null && bootTimeSeconds > 0L) {
            return "bt-" + bootTimeSeconds;
        }
        // Avoid java.lang.Math.floorDiv (API 24+) because minSdkVersion is 22.
        long bootEpochMs = wallClockMs - elapsedRealtimeMs;
        long bucket = bootEpochMs > 0L ? bootEpochMs / FALLBACK_BUCKET_MS : 0L;
        return "rt-" + bucket;
    }

    private static String readBootCount(Context context) {
        if (context == null) {
            return null;
        }
        try {
            ContentResolver resolver = context.getContentResolver();
            int value = Settings.Global.getInt(resolver, "boot_count", -1);
            return value >= 0 ? String.valueOf(value) : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static Long readBootTimeSeconds() {
        try (BufferedReader reader = new BufferedReader(new FileReader(PROC_STAT_PATH))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (!line.startsWith("btime ")) {
                    continue;
                }
                String[] parts = line.trim().split("\\s+");
                if (parts.length == 2) {
                    long seconds = Long.parseLong(parts[1]);
                    if (seconds > 0L) {
                        return seconds;
                    }
                }
            }
        } catch (Exception ignored) {
            // /proc/stat is normally readable; fall back to the derived boot epoch.
        }
        return null;
    }
}
