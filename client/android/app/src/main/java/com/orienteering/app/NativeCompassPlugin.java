package com.orienteering.app;

import android.app.Activity;
import android.content.Context;
import android.hardware.GeomagneticField;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Display;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Offline orientation compass for the runner app.
 *
 * <p>Sensor strategy: {@code TYPE_ROTATION_VECTOR} first, falling back to
 * {@code TYPE_ACCELEROMETER + TYPE_MAGNETIC_FIELD}. {@code TYPE_GAME_ROTATION_VECTOR} is never
 * used because it has no geomagnetic north reference.
 *
 * <p>Readings are remapped for the current display rotation, smoothed in unit-circle space,
 * guarded against stale / unreliable / over-tilted states and corrected to true north with
 * {@link GeomagneticField} once a valid WGS-84 position is supplied. All sensor listeners and the
 * keep-screen-on flag are force-released in {@code handleOnPause} / {@code handleOnDestroy}.
 */
@CapacitorPlugin(name = "NativeCompass")
public class NativeCompassPlugin extends Plugin implements SensorEventListener {
    private static final String EVENT_HEADING = "heading";
    private static final String EVENT_LIFECYCLE = "lifecycle";

    private static final String MODE_ROTATION_VECTOR = "rotation-vector";
    private static final String MODE_ACCEL_MAGNETIC = "accel-magnetic";
    private static final String MODE_UNAVAILABLE = "unavailable";
    private static final String NORTH_TRUE = "true";
    private static final String NORTH_MAGNETIC = "magnetic";

    private static final int DEFAULT_RATE_HZ = 12;
    private static final int MIN_RATE_HZ = 1;
    private static final int MAX_RATE_HZ = 30;
    private static final long DEFAULT_STALE_TIMEOUT_MS = 1_500L;
    private static final long MIN_STALE_TIMEOUT_MS = 500L;
    private static final long MAX_STALE_TIMEOUT_MS = 10_000L;
    private static final long WATCHDOG_INTERVAL_MS = 500L;
    private static final double SMOOTHING_ALPHA = 0.35;

    private final Object lock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(SMOOTHING_ALPHA);
    private final float[] rotationMatrix = new float[9];
    private final float[] remappedMatrix = new float[9];
    private final float[] orientationValues = new float[3];
    private final float[] gravity = new float[3];
    private final float[] geomagnetic = new float[3];

    private boolean sensorsResolved = false;
    private Sensor rotationVectorSensor;
    private Sensor accelerometerSensor;
    private Sensor magneticSensor;

    private boolean running = false;
    /** Session generation: every start/stop bumps it so late async work can be discarded. */
    private int generation = 0;
    /** False between {@link #handleOnPause()} and {@link #handleOnResume()}. */
    private boolean foreground = true;
    private int rateHz = DEFAULT_RATE_HZ;
    private long staleTimeoutMs = DEFAULT_STALE_TIMEOUT_MS;
    private String activeMode = MODE_UNAVAILABLE;

    private long lastVectorMs = 0L;
    private long lastSampleMs = 0L;
    private long lastEmitMs = 0L;
    private long lastStaleEmitMs = 0L;
    private boolean hasValidSample = false;
    private boolean matrixValid = false;
    private boolean staleEmitted = false;
    private double lastMagneticHeadingDeg = Double.NaN;
    private double tiltDeg = Double.NaN;
    private boolean tiltTooSteep = false;
    private int surfaceRotation = CompassMath.ROTATION_0;
    // Fail closed until the sensor service reports an accuracy; Android dispatches it on registration.
    private int accuracyStatus = CompassMath.ACCURACY_UNRELIABLE;
    /** Accuracy carried by the last sample that actually updated the smoother. */
    private int lastSmoothingAccuracy = CompassMath.ACCURACY_UNRELIABLE;
    private boolean hasGravity = false;
    private boolean hasGeomagnetic = false;
    private long lastGravityMs = 0L;
    private long lastMagneticMs = 0L;

    private Double declinationDeg = null;
    /** Wall-clock instant after which {@link #declinationDeg} no longer matches the position. */
    private Long declinationExpiresAtMs = null;
    private boolean keepScreenOn = false;
    private Runnable watchdogRunnable;

    private int lastEmittedAccuracy = Integer.MIN_VALUE;
    private boolean lastEmittedTilt = false;
    private boolean lastEmittedHeadingValid = false;
    private boolean lastEmittedStale = false;

    @PluginMethod
    public void getAvailability(PluginCall call) {
        String mode = resolveMode();
        JSObject ret = new JSObject();
        ret.put("available", !MODE_UNAVAILABLE.equals(mode));
        ret.put("mode", mode);
        synchronized (lock) {
            ret.put("hasRotationVector", rotationVectorSensor != null);
            ret.put("hasAccelerometer", accelerometerSensor != null);
            ret.put("hasMagnetometer", magneticSensor != null);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        final int requestedRate = clampRate(call.getInt("rateHz", DEFAULT_RATE_HZ));
        final long requestedStale = clampStaleTimeout(call.getInt("staleTimeoutMs", (int) DEFAULT_STALE_TIMEOUT_MS));
        final String mode = resolveMode();
        if (MODE_UNAVAILABLE.equals(mode)) {
            call.reject("Compass sensors unavailable on this device", "SENSOR_UNAVAILABLE");
            return;
        }

        runOnMain(() -> {
            int startedGeneration = 0;
            boolean alreadyRunning = false;
            String failure = null;
            String failureCode = null;
            synchronized (lock) {
                if (!foreground) {
                    // Queued before a pause: registering now would listen in the background.
                    failure = "Compass start ignored while the app is in the background";
                    failureCode = "APP_BACKGROUND";
                } else {
                    generation++;
                    startedGeneration = generation;
                    rateHz = requestedRate;
                    staleTimeoutMs = requestedStale;
                    alreadyRunning = running;
                    if (!running) {
                        SensorManager sm = getSensorManager();
                        if (!registerListenersLocked(sm, mode)) {
                            unregisterListenersLocked(sm);
                            failure = "Failed to register compass sensor listeners";
                            failureCode = "SENSOR_REGISTER_FAILED";
                        } else {
                            running = true;
                            activeMode = mode;
                            resetReadingStateLocked();
                        }
                    } else {
                        // Idempotent restart: only the sampling rate / stale window changed.
                        activeMode = mode;
                    }
                    // A rate switch bumps the generation, so the previous watchdog has retired:
                    // every successful start leaves exactly one watchdog for this generation.
                    if (failure == null) {
                        scheduleWatchdogLocked();
                    }
                }
            }
            if (failure != null) {
                call.reject(failure, failureCode);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("alreadyRunning", alreadyRunning);
            ret.put("mode", mode);
            ret.put("rateHz", requestedRate);
            ret.put("staleTimeoutMs", requestedStale);
            ret.put("generation", startedGeneration);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        runOnMain(() -> {
            int stoppedGeneration;
            synchronized (lock) {
                generation++;
                stoppedGeneration = generation;
                forceStopLocked();
            }
            JSObject ret = new JSObject();
            ret.put("stopped", true);
            ret.put("generation", stoppedGeneration);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void setLocation(PluginCall call) {
        Double lat = call.getDouble("lat");
        Double lng = call.getDouble("lng");
        Double altitude = call.getDouble("altitude");
        if (lat == null || lng == null || !isFinite(lat) || !isFinite(lng) || lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) {
            call.reject("Invalid location", "INVALID_LOCATION");
            return;
        }
        Long expiresAtMs = call.getLong("expiresAtMs");
        long nowMs = System.currentTimeMillis();
        if (expiresAtMs == null || expiresAtMs <= nowMs) {
            // The position is already outside its validity window: never apply it.
            call.reject("Location expired", "LOCATION_EXPIRED");
            return;
        }
        // Missing altitude is approximated with 0 m; declination changes very slowly with height.
        double altitudeM = altitude != null && isFinite(altitude) ? altitude : 0.0;
        double declination = new GeomagneticField(
            (float) lat.doubleValue(),
            (float) lng.doubleValue(),
            (float) altitudeM,
            nowMs
        ).getDeclination();
        synchronized (lock) {
            declinationDeg = declination;
            declinationExpiresAtMs = expiresAtMs;
            // Force the next reading out so the north mode switch is not hidden by throttling.
            lastEmitMs = 0L;
        }
        JSObject ret = new JSObject();
        ret.put("applied", true);
        ret.put("declinationDeg", declination);
        ret.put("northMode", NORTH_TRUE);
        ret.put("expiresAtMs", expiresAtMs);
        call.resolve(ret);
    }

    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", Boolean.FALSE));
        runOnMain(() -> {
            boolean applied;
            synchronized (lock) {
                // A toggle queued before a pause must not re-enable the flag in the background.
                applied = foreground && applyKeepScreenOnLocked(enabled);
            }
            JSObject ret = new JSObject();
            ret.put("enabled", applied && enabled);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        JSObject ret = new JSObject();
        long nowMs = System.currentTimeMillis();
        synchronized (lock) {
            ret.put("running", running);
            ret.put("mode", activeMode);
            ret.put("generation", generation);
            ret.put("rateHz", rateHz);
            ret.put("staleTimeoutMs", staleTimeoutMs);
            ret.put("keepScreenOn", keepScreenOn);
            ret.put("accuracy", CompassMath.accuracyLabel(accuracyStatus));
            ret.put("tiltTooSteep", tiltTooSteep);
            putDouble(ret, "tiltDeg", tiltDeg);
            Double usableDeclination = CompassMath.usableDeclination(declinationDeg, declinationExpiresAtMs, nowMs);
            ret.put("northMode", usableDeclination == null ? NORTH_MAGNETIC : NORTH_TRUE);
            ret.put("declinationDeg", usableDeclination == null ? JSObject.NULL : usableDeclination);
            ret.put("stale", CompassMath.isStale(SystemClock.elapsedRealtime(), lastSampleMs, staleTimeoutMs));
            ret.put("screenRotation", surfaceRotation);
        }
        call.resolve(ret);
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (event == null || event.sensor == null || event.values == null) {
            return;
        }
        JSObject payload;
        synchronized (lock) {
            payload = processSensorEventLocked(event, SystemClock.elapsedRealtime());
        }
        if (payload != null) {
            notifyListeners(EVENT_HEADING, payload);
        }
    }

    /** Returns a payload to emit, or null when the sample was dropped or throttled. */
    private JSObject processSensorEventLocked(SensorEvent event, long nowMs) {
        if (!running) {
            return null;
        }
        int type = event.sensor.getType();
        // SensorEvent.timestamp and elapsedRealtime share the boot-time clock.
        long sampleMs = event.timestamp / 1_000_000L;
        long previousMs = type == Sensor.TYPE_ROTATION_VECTOR ? lastVectorMs
            : type == Sensor.TYPE_ACCELEROMETER ? lastGravityMs : lastMagneticMs;
        if (!CompassMath.acceptSample(nowMs, sampleMs, previousMs, staleTimeoutMs)) {
            return null;
        }
        boolean fallbackPair = type == Sensor.TYPE_ACCELEROMETER || type == Sensor.TYPE_MAGNETIC_FIELD;
        if (type == Sensor.TYPE_ROTATION_VECTOR) {
            if (event.values.length < 3) {
                return null;
            }
            lastVectorMs = sampleMs;
            // A fresh registration starts its accuracy queue at "unreliable" and only reports
            // later changes, so the accepted sample's own accuracy is authoritative. Reading it
            // per frame also stops a late accuracy callback from restoring a previous value.
            accuracyStatus = event.accuracy;
            SensorManager.getRotationMatrixFromVector(rotationMatrix, event.values);
            matrixValid = true;
        } else if (type == Sensor.TYPE_ACCELEROMETER) {
            // Gravity only: the accelerometer must never overwrite the compass accuracy. The
            // fused accuracy comes from the rotation vector and the fallback one from the
            // magnetometer below.
            copyValues(gravity, event.values);
            hasGravity = true;
            lastGravityMs = sampleMs;
            if (!hasGeomagnetic) {
                return null;
            }
            matrixValid = SensorManager.getRotationMatrix(rotationMatrix, null, gravity, geomagnetic);
        } else if (type == Sensor.TYPE_MAGNETIC_FIELD) {
            copyValues(geomagnetic, event.values);
            hasGeomagnetic = true;
            lastMagneticMs = sampleMs;
            // The magnetometer is the direction source of the fallback pair.
            accuracyStatus = event.accuracy;
            if (!hasGravity) {
                return null;
            }
            matrixValid = SensorManager.getRotationMatrix(rotationMatrix, null, gravity, geomagnetic);
        } else {
            return null;
        }

        if (fallbackPair && !CompassMath.isDualStreamFresh(nowMs, lastGravityMs, lastMagneticMs, staleTimeoutMs)) {
            // One fallback stream has gone quiet: the matrix mixes a frozen sample with a live
            // one, so the heading must not count as a live direction.
            hasValidSample = false;
            if (staleEmitted) {
                return null;
            }
            staleEmitted = true;
            lastStaleEmitMs = nowMs;
            lastEmitMs = nowMs;
            return buildPayloadLocked(nowMs, true, "INPUT_STALE");
        }

        if (!matrixValid) {
            hasValidSample = false;
            lastSampleMs = 0L;
            return maybeBuildPayloadLocked(nowMs, "ROTATION_MATRIX_FAILED");
        }

        int rotation = currentSurfaceRotation();
        if (rotation != surfaceRotation) {
            surfaceRotation = rotation;
            // Drop the filter history so the new orientation cannot inherit a transient tail.
            smoother.reset();
        }
        int[] axes = CompassMath.remapAxesForRotation(rotation);
        if (!SensorManager.remapCoordinateSystem(rotationMatrix, axes[0], axes[1], remappedMatrix)) {
            matrixValid = false;
            hasValidSample = false;
            lastSampleMs = 0L;
            return maybeBuildPayloadLocked(nowMs, "REMAP_FAILED");
        }
        SensorManager.getOrientation(remappedMatrix, orientationValues);
        double rawDeg = CompassMath.headingFromAzimuth(orientationValues[0]);
        if (Double.isNaN(rawDeg)) {
            matrixValid = false;
            hasValidSample = false;
            lastSampleMs = 0L;
            return maybeBuildPayloadLocked(nowMs, "ORIENTATION_FAILED");
        }

        // A stream that went quiet past the stale window (the watchdog already reported it, or
        // it has not ticked yet, or one leg of the fallback pair dropped out) leaves the
        // smoother on a direction from before the gap. Rebuild it from the recovered heading so
        // the first live frame cannot be dragged towards the old bearing and be mistaken for an
        // aligned lock. Continuous sampling stays inside the window and keeps its history.
        if (CompassMath.isStale(nowMs, lastSampleMs, staleTimeoutMs)) {
            smoother.reset();
        }
        // Samples taken while the accuracy was unreliable are already inside the filter. Drop
        // them before the first reliable frame so the recovered direction is shown as measured
        // instead of a blend with the old one (an opposite sample would not move at all).
        if (CompassMath.entersReliableAccuracy(lastSmoothingAccuracy, accuracyStatus)) {
            smoother.reset();
        }
        // Tilt is judged before the smoother runs: while the phone was too steep the filter kept
        // collecting headings from that pose, so the frame that leaves the guard must drop them
        // before averaging in its own heading. Otherwise the recovered direction is dragged
        // towards the tilted bearing (an opposite sample does not even move) and can pass as
        // aligned. Continuous tilting inside the guard keeps its history.
        tiltDeg = CompassMath.tiltDegFromRotationMatrix(rotationMatrix);
        if (CompassMath.exitsTiltGuard(tiltTooSteep, tiltDeg)) {
            smoother.reset();
        }
        tiltTooSteep = CompassMath.nextTiltTooSteep(tiltTooSteep, tiltDeg);
        lastMagneticHeadingDeg = smoother.update(rawDeg);
        lastSmoothingAccuracy = accuracyStatus;
        hasValidSample = !Double.isNaN(lastMagneticHeadingDeg);
        if (hasValidSample) {
            lastSampleMs = fallbackPair ? Math.min(lastGravityMs, lastMagneticMs) : sampleMs;
            staleEmitted = false;
        }
        return maybeBuildPayloadLocked(nowMs, null);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        // Accuracy is taken from every accepted sample (see processSensorEventLocked). A queued
        // callback from a previous registration must not resurrect an old accuracy, so this
        // callback deliberately changes no state.
    }

    @Override
    protected void handleOnPause() {
        synchronized (lock) {
            foreground = false;
            generation++;
            forceStopLocked();
        }
        notifyLifecycle("pause");
        super.handleOnPause();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        synchronized (lock) {
            foreground = true;
        }
        // The front end re-checks its page / collapsed state and decides whether to restart.
        notifyLifecycle("resume");
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (lock) {
            generation++;
            forceStopLocked();
        }
        super.handleOnDestroy();
    }

    private void notifyLifecycle(String state) {
        JSObject payload = new JSObject();
        payload.put("state", state);
        notifyListeners(EVENT_LIFECYCLE, payload);
    }

    private void runOnMain(Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private SensorManager getSensorManager() {
        Context ctx = getContext();
        if (ctx == null) {
            return null;
        }
        return (SensorManager) ctx.getSystemService(Context.SENSOR_SERVICE);
    }

    private void ensureSensorsLocked() {
        if (sensorsResolved) {
            return;
        }
        sensorsResolved = true;
        SensorManager sm = getSensorManager();
        if (sm == null) {
            return;
        }
        rotationVectorSensor = sm.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        accelerometerSensor = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        magneticSensor = sm.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD);
    }

    private String resolveMode() {
        synchronized (lock) {
            ensureSensorsLocked();
            if (rotationVectorSensor != null) {
                return MODE_ROTATION_VECTOR;
            }
            if (accelerometerSensor != null && magneticSensor != null) {
                return MODE_ACCEL_MAGNETIC;
            }
            return MODE_UNAVAILABLE;
        }
    }

    private boolean registerListenersLocked(SensorManager sm, String mode) {
        if (sm == null) {
            return false;
        }
        if (MODE_ROTATION_VECTOR.equals(mode)) {
            return rotationVectorSensor != null
                && sm.registerListener(this, rotationVectorSensor, SensorManager.SENSOR_DELAY_GAME, mainHandler);
        }
        if (MODE_ACCEL_MAGNETIC.equals(mode)) {
            boolean accel = accelerometerSensor != null
                && sm.registerListener(this, accelerometerSensor, SensorManager.SENSOR_DELAY_GAME, mainHandler);
            boolean magnetic = magneticSensor != null
                && sm.registerListener(this, magneticSensor, SensorManager.SENSOR_DELAY_GAME, mainHandler);
            return accel && magnetic;
        }
        return false;
    }

    private void unregisterListenersLocked(SensorManager sm) {
        if (sm == null) {
            return;
        }
        try {
            sm.unregisterListener(this);
        } catch (IllegalArgumentException ignored) {
            // Already unregistered.
        }
    }

    private void resetReadingStateLocked() {
        smoother.reset();
        hasValidSample = false;
        matrixValid = false;
        staleEmitted = false;
        lastSampleMs = 0L;
        lastEmitMs = 0L;
        lastStaleEmitMs = 0L;
        lastMagneticHeadingDeg = Double.NaN;
        tiltDeg = Double.NaN;
        tiltTooSteep = false;
        hasGravity = false;
        hasGeomagnetic = false;
        lastVectorMs = 0L;
        lastGravityMs = 0L;
        lastMagneticMs = 0L;
        surfaceRotation = currentSurfaceRotation();
        // A fresh registration must not inherit the accuracy of the previous session.
        accuracyStatus = CompassMath.ACCURACY_UNRELIABLE;
        lastSmoothingAccuracy = CompassMath.ACCURACY_UNRELIABLE;
        lastEmittedAccuracy = Integer.MIN_VALUE;
        lastEmittedTilt = false;
        lastEmittedHeadingValid = false;
        lastEmittedStale = false;
    }

    private void forceStopLocked() {
        unregisterListenersLocked(getSensorManager());
        running = false;
        activeMode = MODE_UNAVAILABLE;
        cancelWatchdogLocked();
        applyKeepScreenOnLocked(false);
        hasValidSample = false;
        matrixValid = false;
        staleEmitted = false;
        // Stopping drops every precision fact: the next session starts fail-closed.
        accuracyStatus = CompassMath.ACCURACY_UNRELIABLE;
        lastSmoothingAccuracy = CompassMath.ACCURACY_UNRELIABLE;
    }

    private void cancelWatchdogLocked() {
        if (watchdogRunnable != null) {
            mainHandler.removeCallbacks(watchdogRunnable);
            watchdogRunnable = null;
        }
    }

    private void scheduleWatchdogLocked() {
        cancelWatchdogLocked();
        final int scheduledGeneration = generation;
        watchdogRunnable = new Runnable() {
            @Override
            public void run() {
                JSObject payload = null;
                synchronized (lock) {
                    if (!CompassMath.isCurrentSession(scheduledGeneration, generation, foreground)) {
                        return;
                    }
                    long nowMs = SystemClock.elapsedRealtime();
                    boolean stale = CompassMath.isStale(nowMs, lastSampleMs, staleTimeoutMs);
                    if (stale && (!staleEmitted || nowMs - lastStaleEmitMs >= staleTimeoutMs)) {
                        staleEmitted = true;
                        lastStaleEmitMs = nowMs;
                        lastEmitMs = nowMs;
                        payload = buildPayloadLocked(nowMs, true, hasValidSample ? null : "NO_SAMPLE");
                    }
                    if (CompassMath.isCurrentSession(scheduledGeneration, generation, foreground)) {
                        mainHandler.postDelayed(this, WATCHDOG_INTERVAL_MS);
                    }
                }
                if (payload != null) {
                    notifyListeners(EVENT_HEADING, payload);
                }
            }
        };
        mainHandler.postDelayed(watchdogRunnable, WATCHDOG_INTERVAL_MS);
    }

    private JSObject maybeBuildPayloadLocked(long nowMs, String error) {
        long minIntervalMs = Math.max(1L, Math.round(1000.0 / Math.max(1, rateHz)));
        boolean headingValid = hasValidSample;
        boolean stateChanged = accuracyStatus != lastEmittedAccuracy
            || tiltTooSteep != lastEmittedTilt
            || headingValid != lastEmittedHeadingValid
            || lastEmittedStale;
        if (nowMs - lastEmitMs < minIntervalMs && !stateChanged) {
            return null;
        }
        lastEmitMs = nowMs;
        return buildPayloadLocked(nowMs, false, error);
    }

    private JSObject buildPayloadLocked(long nowMs, boolean stale, String error) {
        boolean headingValid = hasValidSample && !Double.isNaN(lastMagneticHeadingDeg);
        boolean accuracyReliable = CompassMath.isReliableAccuracy(accuracyStatus);
        boolean reliable = headingValid && !stale && accuracyReliable && !tiltTooSteep && matrixValid;

        lastEmittedAccuracy = accuracyStatus;
        lastEmittedTilt = tiltTooSteep;
        lastEmittedHeadingValid = headingValid;
        lastEmittedStale = stale;

        JSObject payload = new JSObject();
        // Preserve sample age when converting to the JS epoch clock.
        long wallMs = System.currentTimeMillis();
        payload.put("timestamp", headingValid && !stale ? wallMs - (nowMs - lastSampleMs) : wallMs);
        payload.put("generation", generation);
        payload.put("mode", activeMode);
        payload.put("screenRotation", surfaceRotation);
        payload.put("accuracy", CompassMath.accuracyLabel(accuracyStatus));
        payload.put("reliable", reliable);
        payload.put("headingValid", headingValid);
        payload.put("stale", stale);
        payload.put("tiltTooSteep", tiltTooSteep);
        putDouble(payload, "tiltDeg", tiltDeg);
        putDouble(payload, "magneticHeading", headingValid ? lastMagneticHeadingDeg : Double.NaN);
        // Expired positions fall back to magnetic north; the lock is stored against magnetic
        // north, so the physical target does not move when the correction drops out.
        Double usableDeclination = CompassMath.usableDeclination(declinationDeg, declinationExpiresAtMs, wallMs);
        if (headingValid && usableDeclination != null) {
            payload.put("trueHeading", CompassMath.applyDeclination(lastMagneticHeadingDeg, usableDeclination));
            payload.put("northMode", NORTH_TRUE);
            putDouble(payload, "declinationDeg", usableDeclination);
        } else {
            payload.put("trueHeading", JSObject.NULL);
            payload.put("northMode", NORTH_MAGNETIC);
            payload.put("declinationDeg", JSObject.NULL);
        }
        payload.put("error", error == null ? JSObject.NULL : error);
        return payload;
    }

    private boolean applyKeepScreenOnLocked(boolean enabled) {
        Activity activity = getActivity();
        if (activity == null || activity.getWindow() == null) {
            keepScreenOn = false;
            return false;
        }
        if (enabled) {
            activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        keepScreenOn = enabled;
        return true;
    }

    @SuppressWarnings("deprecation")
    private int currentSurfaceRotation() {
        Activity activity = getActivity();
        if (activity == null) {
            return CompassMath.ROTATION_0;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Display display = activity.getDisplay();
            if (display != null) {
                return display.getRotation();
            }
        }
        WindowManager windowManager = (WindowManager) activity.getSystemService(Context.WINDOW_SERVICE);
        if (windowManager != null) {
            Display display = windowManager.getDefaultDisplay();
            if (display != null) {
                return display.getRotation();
            }
        }
        return CompassMath.ROTATION_0;
    }

    private static void copyValues(float[] target, float[] source) {
        int length = Math.min(target.length, source.length);
        for (int i = 0; i < length; i++) {
            target[i] = source[i];
        }
    }

    private static void putDouble(JSObject target, String key, double value) {
        if (Double.isNaN(value) || Double.isInfinite(value)) {
            target.put(key, JSObject.NULL);
        } else {
            target.put(key, value);
        }
    }

    private static boolean isFinite(double value) {
        return !Double.isNaN(value) && !Double.isInfinite(value);
    }

    private static int clampRate(Integer requested) {
        if (requested == null) {
            return DEFAULT_RATE_HZ;
        }
        return Math.max(MIN_RATE_HZ, Math.min(MAX_RATE_HZ, requested));
    }

    private static long clampStaleTimeout(Integer requested) {
        if (requested == null) {
            return DEFAULT_STALE_TIMEOUT_MS;
        }
        return Math.max(MIN_STALE_TIMEOUT_MS, Math.min(MAX_STALE_TIMEOUT_MS, requested.longValue()));
    }
}
