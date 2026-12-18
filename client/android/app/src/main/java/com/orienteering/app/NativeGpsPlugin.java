package com.orienteering.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Zero-GMS Capacitor plugin wrapping Android's native LocationManager.
 * Prefers GPS_PROVIDER for outdoor accuracy with NETWORK_PROVIDER fallback for indoor debugging.
 */
@CapacitorPlugin(
    name = "NativeGps",
    permissions = {
        @Permission(
            alias = "location",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            }
        ),
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class NativeGpsPlugin extends Plugin {
    private static final String EVENT_LOCATION_UPDATE = "locationUpdate";
    private static final long DEFAULT_MIN_TIME_MS = 1_000L;
    private static final float DEFAULT_MIN_DISTANCE_M = 0f;
    private static final long DEFAULT_TIMEOUT_MS = 8_000L;
    private static final long NETWORK_FALLBACK_GRACE_MS = 1_500L;
    private static final long BUFFER_RETENTION_MS = 60_000L;
    private static final int MAX_BUFFER_SIZE = 50;
    private static final double UNKNOWN_ACCURACY_M = 9_999.0;

    /**
     * Keep legacy no-argument requests on the location alias only. The probe's
     * notification alias is requested explicitly by the tracking bridge and
     * must never leak into the check-in permission dialog.
     */
    @Override
    @PluginMethod
    public void requestPermissions(PluginCall call) {
        JSArray provided = call.getArray("permissions");
        if (provided == null || provided.length() == 0) {
            JSArray onlyLocation = new JSArray();
            onlyLocation.put("location");
            call.getData().put("permissions", onlyLocation);
        }
        super.requestPermissions(call);
    }

    private final Object lock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Deque<GpsFixSelector.Fix> recentFixes = new ArrayDeque<>();
    private final Set<OneShotRequest> activeOneShots = new HashSet<>();

    private LocationListener watchListener;
    private boolean watching = false;
    private TrackProbeBridgeCoordinator trackProbeCoordinator;

    private static final class OneShotRequest {
        LocationListener listener;
        Runnable timeoutRunnable;
        Runnable graceRunnable;
    }

    @PluginMethod
    public void getProviderStatus(PluginCall call) {
        LocationManager lm = getLocationManager();
        Context ctx = getContext();
        boolean notificationGranted = ctx != null
            && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        JSObject ret = new JSObject();
        ret.put("hasFinePermission", hasFineLocationPermission());
        ret.put("hasCoarsePermission", hasCoarseLocationPermission());
        ret.put("hasPermission", hasAnyLocationPermission());
        ret.put(
            "hasNotificationPermission",
            TrackRecorderGate.isNotificationPermissionGranted(
                Build.VERSION.SDK_INT,
                notificationGranted
            )
        );
        ret.put("gpsEnabled", isProviderEnabledSafe(lm, LocationManager.GPS_PROVIDER));
        ret.put("networkEnabled", isProviderEnabledSafe(lm, LocationManager.NETWORK_PROVIDER));
        synchronized (lock) {
            ret.put("watching", watching);
        }
        call.resolve(ret);
    }

    /**
     * Starts the Android 14 location foreground-service probe. The promise is
     * only accepted after the bridge has verified a visible MainActivity, an
     * exact (fine) location grant and the notification permission. The service
     * repeats the same gate before calling startForeground().
     */
    @PluginMethod
    public void startTrackProbe(PluginCall call) {
        Activity activity = getActivity();
        Context context = getContext();
        boolean activityVisible = activity != null
            && context != null
            && !activity.isFinishing()
            && !activity.isDestroyed()
            && activity instanceof MainActivity
            && MainActivity.isActivityVisible();
        String rejection = TrackRecorderService.evaluateStartGate(context, activityVisible);
        if (rejection != null) {
            call.reject("Track probe start blocked: " + rejection, rejection);
            return;
        }

        int minTimeMs = Math.max(
            250,
            call.getInt("minTimeMs", (int) TrackRecorderService.DEFAULT_MIN_TIME_MS)
        );
        float minDistanceM = Math.max(
            0f,
            call.getFloat("minDistanceM", TrackRecorderService.DEFAULT_MIN_DISTANCE_M)
        );
        getTrackProbeCoordinator().start(minTimeMs, minDistanceM, (started, reason, alreadyRunning) -> {
            if (!started) {
                String code = reason == null
                    ? TrackProbeBridgeCoordinator.REASON_START_FAILED
                    : reason;
                String message;
                if (TrackProbeBridgeCoordinator.REASON_START_TIMEOUT.equals(code)) {
                    message = "Timed out waiting for track probe service to start";
                } else if (TrackProbeBridgeCoordinator.REASON_START_FAILED.equals(code)) {
                    message = "Failed to start track probe service";
                } else {
                    message = "Track probe start blocked: " + code;
                }
                call.reject(message, code);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("alreadyRunning", alreadyRunning);
            call.resolve(ret);
        });
    }

    /**
     * Stops the probe. This promise only resolves after the service has
     * unregistered its location listener, flushed and closed the segment file,
     * persisted the reason and removed the foreground notification.
     */
    @PluginMethod
    public void stopTrackProbe(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Application context unavailable", "UNAVAILABLE");
            return;
        }
        String rawReason = call.getString("reason", TrackRecorderController.REASON_USER_STOP);
        String reason = rawReason == null || rawReason.trim().isEmpty()
            ? TrackRecorderController.REASON_USER_STOP
            : rawReason;
        getTrackProbeCoordinator().stop(reason, result -> {
            if (result.error != null) {
                call.reject("Track probe stop failed: " + result.error, "STOP_FAILED");
                return;
            }
            call.resolve(toStopResultJSObject(result));
        });
    }

    private synchronized TrackProbeBridgeCoordinator getTrackProbeCoordinator() {
        if (trackProbeCoordinator == null) {
            TrackProbeBridgeCoordinator.Platform platform =
                new TrackProbeBridgeCoordinator.Platform() {
                    @Override
                    public void launchStart(long requestId, int minTimeMs, float minDistanceM) {
                        launchTrackProbeStart(requestId, minTimeMs, minDistanceM);
                    }

                    @Override
                    public void cancelStartOnTimeout(long requestId) {
                        cancelTrackProbeStartOnTimeout(requestId);
                    }

                    @Override
                    public void requestStop(
                        String reason,
                        TrackRecorderController.StopCallback callback
                    ) {
                        Context ctx = getContext();
                        if (ctx == null) {
                            callback.onStopped(
                                new TrackRecorderController.StopResult(
                                    false,
                                    TrackRecorderController.State.IDLE,
                                    TrackRecorderController.REASON_NOT_RUNNING,
                                    null,
                                    null,
                                    0,
                                    null,
                                    "UNAVAILABLE"
                                )
                            );
                            return;
                        }
                        TrackRecorderService.requestStopFromBridge(ctx, reason, callback);
                    }
                };
            TrackProbeBridgeCoordinator.Scheduler scheduler =
                new TrackProbeBridgeCoordinator.Scheduler() {
                    @Override
                    public Cancelable schedule(Runnable task, long delayMs) {
                        mainHandler.postDelayed(task, delayMs);
                        return () -> mainHandler.removeCallbacks(task);
                    }
                };
            trackProbeCoordinator = new TrackProbeBridgeCoordinator(
                platform,
                scheduler,
                TrackRecorderService.START_ACK_TIMEOUT_MS
            );
        }
        return trackProbeCoordinator;
    }

    private void launchTrackProbeStart(long requestId, int minTimeMs, float minDistanceM) {
        Activity activity = getActivity();
        Context context = getContext();
        if (activity == null || context == null) {
            throw new IllegalStateException("Activity unavailable");
        }
        TrackRecorderService.setPendingStartAck(
            requestId,
            (started, reason, alreadyRunning) ->
                getTrackProbeCoordinator().onServiceStartAck(
                    requestId,
                    started,
                    reason,
                    alreadyRunning
                )
        );
        Intent intent = TrackRecorderService.createStartIntent(
            context,
            minTimeMs,
            minDistanceM,
            requestId
        );
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.startForegroundService(intent);
            } else {
                activity.startService(intent);
            }
        } catch (RuntimeException error) {
            TrackRecorderService.clearPendingStartAck(requestId);
            throw error;
        }
    }

    private void cancelTrackProbeStartOnTimeout(long requestId) {
        if (!TrackRecorderService.clearPendingStartAck(requestId)) {
            return;
        }
        Context context = getContext();
        if (context == null) {
            return;
        }
        try {
            context.stopService(new Intent(context, TrackRecorderService.class));
        } catch (RuntimeException ignored) {}
    }

    @PluginMethod
    public void getTrackProbeStatus(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Application context unavailable", "UNAVAILABLE");
            return;
        }
        TrackRecorderController.Snapshot snapshot = TrackRecorderService.getStatusSnapshot(context);
        JSObject ret = new JSObject();
        ret.put("state", snapshot.state.name());
        ret.put("recording", snapshot.recording);
        putNullable(ret, "bootId", snapshot.bootId);
        putNullable(ret, "segmentFile", snapshot.segmentFile);
        ret.put("pointCount", snapshot.pointCount);
        putNullable(ret, "stopReason", snapshot.stopReason);
        putNullable(ret, "stopRecordFile", snapshot.stopRecordFile);
        call.resolve(ret);
    }

    @PluginMethod
    public void startWatch(PluginCall call) {
        if (!hasAnyLocationPermission()) {
            call.reject("Location permission not granted", "PERMISSION_DENIED");
            return;
        }
        LocationManager lm = getLocationManager();
        if (lm == null) {
            call.reject("LocationManager unavailable", "LOCATION_UNAVAILABLE");
            return;
        }

        long minTimeMs = Math.max(250L, call.getInt("minTimeMs", (int) DEFAULT_MIN_TIME_MS).longValue());
        float minDistanceM = Math.max(0f, call.getFloat("minDistanceM", DEFAULT_MIN_DISTANCE_M));

        LocationListener newListener = new LocationListener() {
            @Override
            public void onLocationChanged(@NonNull Location location) {
                GpsFixSelector.Fix fix = recordLocation(location, System.currentTimeMillis());
                if (fix != null) {
                    notifyListeners(EVENT_LOCATION_UPDATE, toJSObject(fix));
                }
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}

            @Override
            public void onProviderEnabled(@NonNull String provider) {}

            @Override
            public void onProviderDisabled(@NonNull String provider) {}
        };

        boolean registeredGps = false;
        boolean registeredNetwork = false;
        synchronized (lock) {
            stopWatchLocked(lm);
            if (hasFineLocationPermission()) {
                registeredGps = registerProviderSafe(lm, LocationManager.GPS_PROVIDER, minTimeMs, minDistanceM, newListener);
            }
            registeredNetwork = registerProviderSafe(lm, LocationManager.NETWORK_PROVIDER, minTimeMs, minDistanceM, newListener);
            if (!registeredGps && !registeredNetwork) {
                call.reject("No location provider available on this device", "NO_PROVIDER");
                return;
            }
            watchListener = newListener;
            watching = true;
        }

        // Seed listener with a fresh last-known fix if one already exists.
        GpsFixSelector.Fix seedFix = collectBestFix(lm, System.currentTimeMillis(), GpsFixSelector.DEFAULT_MAX_AGE_MS);
        if (seedFix != null) {
            notifyListeners(EVENT_LOCATION_UPDATE, toJSObject(seedFix));
        }

        JSObject ret = new JSObject();
        ret.put("watching", true);
        ret.put("gpsRegistered", registeredGps);
        ret.put("networkRegistered", registeredNetwork);
        ret.put("gpsEnabled", isProviderEnabledSafe(lm, LocationManager.GPS_PROVIDER));
        ret.put("networkEnabled", isProviderEnabledSafe(lm, LocationManager.NETWORK_PROVIDER));
        call.resolve(ret);
    }

    @PluginMethod
    public void stopWatch(PluginCall call) {
        LocationManager lm = getLocationManager();
        synchronized (lock) {
            stopWatchLocked(lm);
        }
        JSObject ret = new JSObject();
        ret.put("watching", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void getLastPosition(PluginCall call) {
        long maxAgeMs = Math.max(0L, call.getInt("maxAgeMs", (int) GpsFixSelector.DEFAULT_MAX_AGE_MS).longValue());
        JSObject ret = new JSObject();
        if (!hasAnyLocationPermission()) {
            ret.put("fix", JSObject.NULL);
            ret.put("reason", "PERMISSION_DENIED");
            call.resolve(ret);
            return;
        }
        LocationManager lm = getLocationManager();
        if (lm == null) {
            ret.put("fix", JSObject.NULL);
            ret.put("reason", "LOCATION_UNAVAILABLE");
            call.resolve(ret);
            return;
        }

        GpsFixSelector.Fix best = collectBestFix(lm, System.currentTimeMillis(), maxAgeMs);
        if (best != null) {
            ret.put("fix", toJSObject(best));
        } else {
            ret.put("fix", JSObject.NULL);
            ret.put("reason", "NO_FRESH_FIX");
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void getCurrentPosition(PluginCall call) {
        if (!hasAnyLocationPermission()) {
            call.reject("Location permission not granted", "PERMISSION_DENIED");
            return;
        }
        LocationManager lm = getLocationManager();
        if (lm == null) {
            call.reject("LocationManager unavailable", "LOCATION_UNAVAILABLE");
            return;
        }

        long timeoutMs = Math.max(1_000L, call.getInt("timeoutMs", (int) DEFAULT_TIMEOUT_MS).longValue());
        long maxAgeMs = Math.max(0L, call.getInt("maxAgeMs", (int) GpsFixSelector.DEFAULT_MAX_AGE_MS).longValue());

        // Fast path: if we already have a fresh GPS fix, return immediately.
        GpsFixSelector.Fix existing = collectBestFix(lm, System.currentTimeMillis(), maxAgeMs);
        if (existing != null && LocationManager.GPS_PROVIDER.equalsIgnoreCase(existing.provider)) {
            JSObject ret = new JSObject();
            ret.put("fix", toJSObject(existing));
            call.resolve(ret);
            return;
        }

        boolean gpsAvailable = hasFineLocationPermission() && isProviderEnabledSafe(lm, LocationManager.GPS_PROVIDER);
        AtomicBoolean settled = new AtomicBoolean(false);
        OneShotRequest request = new OneShotRequest();
        GpsFixSelector.Fix[] bestNetworkHolder = new GpsFixSelector.Fix[] { existing };

        Runnable finishWithBest = () -> {
            if (!settled.compareAndSet(false, true)) {
                return;
            }
            cleanupOneShot(lm, request);
            JSObject ret = new JSObject();
            GpsFixSelector.Fix chosen;
            synchronized (lock) {
                chosen = bestNetworkHolder[0];
            }
            if (chosen != null) {
                ret.put("fix", toJSObject(chosen));
            } else {
                ret.put("fix", JSObject.NULL);
                ret.put("reason", "TIMEOUT");
            }
            call.resolve(ret);
        };

        request.timeoutRunnable = finishWithBest;
        request.listener = new LocationListener() {
            @Override
            public void onLocationChanged(@NonNull Location location) {
                GpsFixSelector.Fix fix = recordLocation(location, System.currentTimeMillis());
                if (fix == null) {
                    return;
                }
                if (LocationManager.GPS_PROVIDER.equalsIgnoreCase(fix.provider)) {
                    if (settled.compareAndSet(false, true)) {
                        cleanupOneShot(lm, request);
                        JSObject ret = new JSObject();
                        ret.put("fix", toJSObject(fix));
                        call.resolve(ret);
                    }
                    return;
                }
                synchronized (lock) {
                    if (bestNetworkHolder[0] == null) {
                        bestNetworkHolder[0] = fix;
                    } else {
                        List<GpsFixSelector.Fix> pair = new ArrayList<>(2);
                        pair.add(bestNetworkHolder[0]);
                        pair.add(fix);
                        GpsFixSelector.Fix better = GpsFixSelector.selectBestFix(pair, System.currentTimeMillis(), maxAgeMs);
                        bestNetworkHolder[0] = better != null ? better : fix;
                    }
                    if (gpsAvailable && request.graceRunnable == null) {
                        request.graceRunnable = finishWithBest;
                        mainHandler.postDelayed(request.graceRunnable, Math.min(NETWORK_FALLBACK_GRACE_MS, timeoutMs));
                    }
                }
                if (!gpsAvailable) {
                    finishWithBest.run();
                }
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}

            @Override
            public void onProviderEnabled(@NonNull String provider) {}

            @Override
            public void onProviderDisabled(@NonNull String provider) {}
        };

        boolean registeredGps = false;
        boolean registeredNetwork = false;
        synchronized (lock) {
            if (hasFineLocationPermission()) {
                registeredGps = registerProviderSafe(lm, LocationManager.GPS_PROVIDER, 0L, 0f, request.listener);
            }
            registeredNetwork = registerProviderSafe(lm, LocationManager.NETWORK_PROVIDER, 0L, 0f, request.listener);
            if (!registeredGps && !registeredNetwork) {
                JSObject ret = new JSObject();
                ret.put("fix", existing != null ? toJSObject(existing) : JSObject.NULL);
                if (existing == null) {
                    ret.put("reason", "NO_PROVIDER");
                }
                call.resolve(ret);
                return;
            }
            activeOneShots.add(request);
        }

        mainHandler.postDelayed(request.timeoutRunnable, timeoutMs);
    }

    @Override
    protected void handleOnDestroy() {
        LocationManager lm = getLocationManager();
        List<OneShotRequest> toCancel;
        synchronized (lock) {
            stopWatchLocked(lm);
            toCancel = new ArrayList<>(activeOneShots);
            activeOneShots.clear();
        }
        for (OneShotRequest req : toCancel) {
            cleanupOneShot(lm, req);
        }
        super.handleOnDestroy();
    }

    private void cleanupOneShot(LocationManager lm, OneShotRequest req) {
        Runnable timeoutToCancel;
        Runnable graceToCancel;
        LocationListener listenerToRemove;
        synchronized (lock) {
            timeoutToCancel = req.timeoutRunnable;
            graceToCancel = req.graceRunnable;
            listenerToRemove = req.listener;
            activeOneShots.remove(req);
        }
        if (timeoutToCancel != null) {
            mainHandler.removeCallbacks(timeoutToCancel);
        }
        if (graceToCancel != null) {
            mainHandler.removeCallbacks(graceToCancel);
        }
        if (lm != null && listenerToRemove != null) {
            try {
                lm.removeUpdates(listenerToRemove);
            } catch (SecurityException | IllegalArgumentException ignored) {}
        }
    }

    private void stopWatchLocked(LocationManager lm) {
        if (lm != null && watchListener != null) {
            try {
                lm.removeUpdates(watchListener);
            } catch (SecurityException | IllegalArgumentException ignored) {}
        }
        watchListener = null;
        watching = false;
    }

    private GpsFixSelector.Fix recordLocation(Location location, long nowMs) {
        if (location == null) {
            return null;
        }
        double accuracy = location.hasAccuracy() ? location.getAccuracy() : UNKNOWN_ACCURACY_M;
        long timestamp = location.getTime() > 0L ? location.getTime() : nowMs;
        String provider = normalizeProvider(location.getProvider());
        GpsFixSelector.Fix fix = new GpsFixSelector.Fix(
            location.getLatitude(),
            location.getLongitude(),
            accuracy,
            timestamp,
            nowMs,
            provider
        );
        if (!GpsFixSelector.isValidFix(fix)) {
            return null;
        }
        synchronized (lock) {
            recentFixes.addLast(fix);
            while (recentFixes.size() > MAX_BUFFER_SIZE) {
                recentFixes.removeFirst();
            }
            while (!recentFixes.isEmpty() && nowMs - recentFixes.peekFirst().effectiveTimeMs() > BUFFER_RETENTION_MS) {
                recentFixes.removeFirst();
            }
        }
        return fix;
    }

    private GpsFixSelector.Fix collectBestFix(LocationManager lm, long nowMs, long maxAgeMs) {
        List<GpsFixSelector.Fix> candidates = new ArrayList<>();
        synchronized (lock) {
            candidates.addAll(recentFixes);
        }
        if (lm != null) {
            if (hasFineLocationPermission()) {
                addLastKnownSafe(lm, LocationManager.GPS_PROVIDER, candidates);
            }
            addLastKnownSafe(lm, LocationManager.NETWORK_PROVIDER, candidates);
        }
        return GpsFixSelector.selectBestFix(candidates, nowMs, maxAgeMs);
    }

    private void addLastKnownSafe(LocationManager lm, String provider, List<GpsFixSelector.Fix> out) {
        try {
            if (!lm.getAllProviders().contains(provider)) {
                return;
            }
            Location loc = lm.getLastKnownLocation(provider);
            if (loc == null) {
                return;
            }
            double accuracy = loc.hasAccuracy() ? loc.getAccuracy() : UNKNOWN_ACCURACY_M;
            long ts = loc.getTime();
            // For getLastKnownLocation, receivedAt is 0 so freshness strictly uses the actual fix timestamp.
            GpsFixSelector.Fix fix = new GpsFixSelector.Fix(
                loc.getLatitude(),
                loc.getLongitude(),
                accuracy,
                ts,
                0L,
                normalizeProvider(loc.getProvider())
            );
            if (GpsFixSelector.isValidFix(fix)) {
                out.add(fix);
            }
        } catch (SecurityException | IllegalArgumentException ignored) {}
    }

    private boolean registerProviderSafe(
        LocationManager lm,
        String provider,
        long minTimeMs,
        float minDistanceM,
        LocationListener listener
    ) {
        try {
            List<String> allProviders = lm.getAllProviders();
            if (allProviders == null || !allProviders.contains(provider)) {
                return false;
            }
            lm.requestLocationUpdates(provider, minTimeMs, minDistanceM, listener, Looper.getMainLooper());
            return true;
        } catch (SecurityException | IllegalArgumentException e) {
            return false;
        }
    }

    private boolean isProviderEnabledSafe(LocationManager lm, String provider) {
        if (lm == null) {
            return false;
        }
        try {
            List<String> allProviders = lm.getAllProviders();
            return allProviders != null && allProviders.contains(provider) && lm.isProviderEnabled(provider);
        } catch (IllegalArgumentException | SecurityException e) {
            return false;
        }
    }

    private LocationManager getLocationManager() {
        Context ctx = getContext();
        if (ctx == null) {
            return null;
        }
        return (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
    }

    private boolean hasFineLocationPermission() {
        Context ctx = getContext();
        return ctx != null && ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasCoarseLocationPermission() {
        Context ctx = getContext();
        return ctx != null && ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasAnyLocationPermission() {
        return hasFineLocationPermission() || hasCoarseLocationPermission();
    }

    private static String normalizeProvider(String rawProvider) {
        if (LocationManager.GPS_PROVIDER.equalsIgnoreCase(rawProvider)) {
            return "gps";
        }
        if (LocationManager.NETWORK_PROVIDER.equalsIgnoreCase(rawProvider)) {
            return "network";
        }
        return rawProvider != null ? rawProvider : "unknown";
    }

    private static JSObject toJSObject(GpsFixSelector.Fix fix) {
        JSObject obj = new JSObject();
        obj.put("lat", fix.lat);
        obj.put("lng", fix.lng);
        obj.put("accuracy", fix.accuracy);
        obj.put("timestamp", fix.timestamp);
        obj.put("receivedAt", fix.effectiveTimeMs());
        obj.put("provider", fix.provider);
        return obj;
    }

    private static JSObject toStopResultJSObject(TrackRecorderController.StopResult result) {
        JSObject ret = new JSObject();
        ret.put("stopped", result.stopped);
        ret.put("state", result.state.name());
        ret.put("reason", result.reason);
        putNullable(ret, "bootId", result.bootId);
        putNullable(ret, "segmentFile", result.segmentFile);
        ret.put("pointCount", result.pointCount);
        putNullable(ret, "stopRecordFile", result.stopRecordFile);
        return ret;
    }

    private static void putNullable(JSObject target, String key, String value) {
        target.put(key, value == null ? JSONObject.NULL : value);
    }
}
