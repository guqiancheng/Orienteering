package com.orienteering.app;

/**
 * Pure compass math with no Android runtime dependency so it can be unit tested on the JVM.
 *
 * <p>All angles are degrees, headings are measured clockwise from north and normalized to
 * {@code [0, 360)}. The axis and surface-rotation constants mirror
 * {@code android.hardware.SensorManager} and {@code android.view.Surface} so the plugin can pass
 * the returned values straight into {@code remapCoordinateSystem}.
 */
public final class CompassMath {
    private CompassMath() {}

    // Mirrors SensorManager.AXIS_*.
    public static final int AXIS_X = 1;
    public static final int AXIS_Y = 2;
    public static final int AXIS_MINUS_X = 0x81;
    public static final int AXIS_MINUS_Y = 0x82;

    // Mirrors Surface.ROTATION_*.
    public static final int ROTATION_0 = 0;
    public static final int ROTATION_90 = 1;
    public static final int ROTATION_180 = 2;
    public static final int ROTATION_270 = 3;

    // Mirrors SensorManager.SENSOR_STATUS_ACCURACY_*.
    public static final int ACCURACY_UNRELIABLE = 0;
    public static final int ACCURACY_LOW = 1;
    public static final int ACCURACY_MEDIUM = 2;
    public static final int ACCURACY_HIGH = 3;

    /** Enter the "tilt too steep" state above this tilt; hysteresis recovers at {@link #TILT_EXIT_DEG}. */
    public static final double TILT_ENTER_DEG = 60.0;
    public static final double TILT_EXIT_DEG = 50.0;

    /** Normalizes any angle to {@code [0, 360)}; NaN / infinite input stays NaN. */
    public static double normalizeDeg(double deg) {
        if (Double.isNaN(deg) || Double.isInfinite(deg)) {
            return Double.NaN;
        }
        double result = deg % 360.0;
        if (result < 0.0) {
            result += 360.0;
        }
        if (result >= 360.0) {
            result -= 360.0;
        }
        return result;
    }

    /** Shortest signed rotation from {@code fromDeg} to {@code toDeg}, in {@code (-180, 180]}. */
    public static double shortestDiff(double fromDeg, double toDeg) {
        double delta = normalizeDeg(toDeg - fromDeg);
        if (Double.isNaN(delta)) {
            return Double.NaN;
        }
        if (delta > 180.0) {
            delta -= 360.0;
        }
        return delta;
    }

    /** Converts an Android azimuth (radians, {@code -PI..PI}) to a normalized heading in degrees. */
    public static double headingFromAzimuth(double azimuthRad) {
        if (Double.isNaN(azimuthRad) || Double.isInfinite(azimuthRad)) {
            return Double.NaN;
        }
        return normalizeDeg(Math.toDegrees(azimuthRad));
    }

    /**
     * Offline true-north correction. Android {@code GeomagneticField} reports east declination as
     * positive, so the magnetic heading is simply shifted by it.
     */
    public static double applyDeclination(double magneticHeadingDeg, double declinationDeg) {
        if (Double.isNaN(magneticHeadingDeg) || Double.isNaN(declinationDeg)) {
            return Double.NaN;
        }
        return normalizeDeg(magneticHeadingDeg + declinationDeg);
    }

    /**
     * Axis pair handed to {@code SensorManager.remapCoordinateSystem} for a display rotation.
     * Unknown rotations fall back to the portrait mapping.
     */
    public static int[] remapAxesForRotation(int surfaceRotation) {
        switch (surfaceRotation) {
            case ROTATION_90:
                return new int[] { AXIS_Y, AXIS_MINUS_X };
            case ROTATION_180:
                return new int[] { AXIS_MINUS_X, AXIS_MINUS_Y };
            case ROTATION_270:
                return new int[] { AXIS_MINUS_Y, AXIS_X };
            case ROTATION_0:
            default:
                return new int[] { AXIS_X, AXIS_Y };
        }
    }

    /**
     * Combined tilt between the screen normal and gravity, taken from the un-remapped rotation
     * matrix so it is independent of the display rotation and covers a face-down phone
     * (tilt approaches 180 degrees).
     */
    public static double tiltDegFromRotationMatrix(float[] rotationMatrix) {
        if (rotationMatrix == null || rotationMatrix.length < 9) {
            return Double.NaN;
        }
        double screenNormalUp = rotationMatrix[8];
        if (Double.isNaN(screenNormalUp)) {
            return Double.NaN;
        }
        double clamped = Math.max(-1.0, Math.min(1.0, screenNormalUp));
        return Math.toDegrees(Math.acos(clamped));
    }

    /**
     * Hysteresis for the tilt guard: enter above 60 degrees, only recover at or below 50 degrees
     * so a phone held around the threshold cannot flicker. An unknown tilt fails closed.
     */
    public static boolean nextTiltTooSteep(boolean previous, double tiltDeg) {
        if (Double.isNaN(tiltDeg) || Double.isInfinite(tiltDeg)) {
            return true;
        }
        if (previous) {
            return tiltDeg > TILT_EXIT_DEG;
        }
        return tiltDeg > TILT_ENTER_DEG;
    }

    /**
     * True only on the frame that leaves the tilt guard, i.e. the first frame whose tilt is back
     * inside the hysteresis window. Headings taken while the phone was too steep are still inside
     * the smoother, so the exit frame has to drop that history before it is averaged in; otherwise
     * the recovered direction is dragged towards the tilted pose and can even pass as aligned.
     * Unknown tilt fails closed: it never counts as an exit.
     */
    public static boolean exitsTiltGuard(boolean previous, double tiltDeg) {
        return previous && !nextTiltTooSteep(previous, tiltDeg);
    }

    /** Only medium / high sensor accuracy may drive the "aligned" guidance. */
    public static boolean isReliableAccuracy(int sensorStatus) {
        return sensorStatus >= ACCURACY_MEDIUM;
    }

    /**
     * True only on the frame that crosses from unreliable / low into medium / high. Samples taken
     * while the magnetometer was unreliable still feed the smoother, so a recovery frame must drop
     * that history before it is averaged in; without it the shown heading is dragged towards the
     * old direction (and a due-opposite sample is even a fixed point of the unit-circle average).
     * Transitions inside the reliable set keep the history so the zero seam stays smooth.
     */
    public static boolean entersReliableAccuracy(int previousStatus, int currentStatus) {
        return !isReliableAccuracy(previousStatus) && isReliableAccuracy(currentStatus);
    }

    public static String accuracyLabel(int sensorStatus) {
        switch (sensorStatus) {
            case ACCURACY_HIGH:
                return "high";
            case ACCURACY_MEDIUM:
                return "medium";
            case ACCURACY_LOW:
                return "low";
            default:
                return "unreliable";
        }
    }

    /** A reading older than the timeout must never be shown as a live direction. */
    public static boolean isStale(long nowMs, long lastSampleMs, long timeoutMs) {
        if (lastSampleMs <= 0L) {
            return true;
        }
        return lastSampleMs > nowMs || nowMs - lastSampleMs > timeoutMs;
    }

    public static boolean acceptSample(long nowMs, long sampleMs, long previousMs, long timeoutMs) {
        return sampleMs > previousMs && !isStale(nowMs, sampleMs, timeoutMs);
    }

    /**
     * A start request, watchdog tick or queued screen flag only counts while the app is in the
     * foreground and it still belongs to the current session generation. Work that was queued
     * before a pause / stop must never switch the sensors or the keep-screen-on flag back on.
     */
    public static boolean isCurrentSession(int observedGeneration, int currentGeneration, boolean foreground) {
        return foreground && observedGeneration == currentGeneration;
    }

    /**
     * Fallback sensor guard: a heading computed from accelerometer + magnetometer is only live
     * while both streams are fresh. A single dead stream must not keep refreshing the reading
     * with a frozen sample from the other sensor.
     */
    public static boolean isDualStreamFresh(long nowMs, long lastGravityMs, long lastMagneticMs, long timeoutMs) {
        return !isStale(nowMs, lastGravityMs, timeoutMs) && !isStale(nowMs, lastMagneticMs, timeoutMs);
    }

    /**
     * Declination usable for a reading issued at {@code nowMs}, or null when no position was
     * applied or the position it was derived from has expired. The compass then falls back to
     * magnetic north instead of reusing a correction from an outdated position.
     */
    public static Double usableDeclination(Double declinationDeg, Long expiresAtMs, long nowMs) {
        if (declinationDeg == null || expiresAtMs == null || Double.isNaN(declinationDeg)) {
            return null;
        }
        return nowMs < expiresAtMs ? declinationDeg : null;
    }

    /**
     * Exponential moving average in the unit-circle space {@code (sin, cos)} so smoothing never
     * drags a heading across the 359 -> 0 seam. Call {@link #reset()} whenever the display
     * rotation changes to avoid a transient tail from the previous orientation.
     */
    public static final class HeadingSmoother {
        private final double alpha;
        private double sin = 0.0;
        private double cos = 0.0;
        private boolean initialized = false;

        public HeadingSmoother(double alpha) {
            if (Double.isNaN(alpha) || alpha <= 0.0 || alpha > 1.0) {
                throw new IllegalArgumentException("alpha must be in (0, 1]");
            }
            this.alpha = alpha;
        }

        public void reset() {
            initialized = false;
            sin = 0.0;
            cos = 0.0;
        }

        public boolean isInitialized() {
            return initialized;
        }

        public double update(double rawDeg) {
            double normalized = normalizeDeg(rawDeg);
            if (Double.isNaN(normalized)) {
                return Double.NaN;
            }
            double rad = Math.toRadians(normalized);
            double rawSin = Math.sin(rad);
            double rawCos = Math.cos(rad);
            if (!initialized) {
                sin = rawSin;
                cos = rawCos;
                initialized = true;
            } else {
                sin = (1.0 - alpha) * sin + alpha * rawSin;
                cos = (1.0 - alpha) * cos + alpha * rawCos;
                // Keep the running vector on the unit circle so the average cannot shrink
                // towards the origin (and lose its direction) over a long session.
                double magnitude = Math.hypot(sin, cos);
                if (magnitude > 1e-9) {
                    sin /= magnitude;
                    cos /= magnitude;
                } else {
                    // Opposite samples cancel out: fall back to the newest reading.
                    sin = rawSin;
                    cos = rawCos;
                }
            }
            if (sin == 0.0 && cos == 0.0) {
                return normalized;
            }
            return normalizeDeg(Math.toDegrees(Math.atan2(sin, cos)));
        }
    }
}
