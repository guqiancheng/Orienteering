package com.orienteering.app;

import java.util.Collection;

/**
 * Pure Java fix model & best-fix selector shared by NativeGpsPlugin and JUnit tests.
 * Keeps coordinate validation and "within maxAgeMs, best accuracy wins" logic deterministic.
 */
public final class GpsFixSelector {
    public static final long DEFAULT_MAX_AGE_MS = 10_000L;
    public static final long FUTURE_SKEW_TOLERANCE_MS = 5_000L;

    public static final class Fix {
        public final double lat;
        public final double lng;
        public final double accuracy;
        public final long timestamp;
        public final long receivedAt;
        public final String provider;

        public Fix(double lat, double lng, double accuracy, long timestamp, long receivedAt, String provider) {
            this.lat = lat;
            this.lng = lng;
            this.accuracy = accuracy;
            this.timestamp = timestamp;
            this.receivedAt = receivedAt;
            this.provider = provider != null ? provider : "unknown";
        }

        public long effectiveTimeMs() {
            return receivedAt > 0L ? receivedAt : timestamp;
        }
    }

    private GpsFixSelector() {}

    public static boolean isValidFix(Fix fix) {
        if (fix == null) {
            return false;
        }
        if (Double.isNaN(fix.lat) || Double.isInfinite(fix.lat) || fix.lat < -90.0 || fix.lat > 90.0) {
            return false;
        }
        if (Double.isNaN(fix.lng) || Double.isInfinite(fix.lng) || fix.lng < -180.0 || fix.lng > 180.0) {
            return false;
        }
        if (Double.isNaN(fix.accuracy) || Double.isInfinite(fix.accuracy) || fix.accuracy < 0.0) {
            return false;
        }
        return fix.effectiveTimeMs() > 0L;
    }

    public static boolean isFresh(Fix fix, long nowMs, long maxAgeMs) {
        if (!isValidFix(fix) || maxAgeMs < 0L) {
            return false;
        }
        long ageMs = nowMs - fix.effectiveTimeMs();
        return ageMs >= -FUTURE_SKEW_TOLERANCE_MS && ageMs <= maxAgeMs;
    }

    /**
     * Selects the best valid fix within maxAgeMs:
     * 1. Lower accuracy (meters) wins.
     * 2. On equal accuracy, "gps" provider wins over non-gps providers.
     * 3. On further tie, newer effective timestamp wins.
     */
    public static Fix selectBestFix(Collection<Fix> candidates, long nowMs, long maxAgeMs) {
        if (candidates == null || candidates.isEmpty()) {
            return null;
        }
        Fix best = null;
        for (Fix candidate : candidates) {
            if (!isFresh(candidate, nowMs, maxAgeMs)) {
                continue;
            }
            if (best == null || isBetter(candidate, best)) {
                best = candidate;
            }
        }
        return best;
    }

    private static boolean isBetter(Fix candidate, Fix current) {
        int accCmp = Double.compare(candidate.accuracy, current.accuracy);
        if (accCmp != 0) {
            return accCmp < 0;
        }
        boolean candidateGps = "gps".equalsIgnoreCase(candidate.provider);
        boolean currentGps = "gps".equalsIgnoreCase(current.provider);
        if (candidateGps != currentGps) {
            return candidateGps;
        }
        return candidate.effectiveTimeMs() > current.effectiveTimeMs();
    }
}
