package com.orienteering.sim.location;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.location.Location;
import android.location.LocationManager;
import android.location.provider.ProviderProperties;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import org.json.JSONObject;

/**
 * Independent GPS source for SIM-DEVICE. It registers a test GPS provider on
 * LocationManager and writes its own injection log (feed.ndjson) inside this
 * app's private data directory. It never accesses the runner app's storage,
 * network, tokens or track files.
 */
public final class LocationFeedService extends Service {
    static final String ACTION_START = "com.orienteering.sim.location.START";
    static final String ACTION_STOP = "com.orienteering.sim.location.STOP";
    static final String EXTRA_CONFIG_B64 = "config_b64";
    private static final String CHANNEL_ID = "feed";
    private static final int NOTIFICATION_ID = 11;

    private static final class RunState {
        FeedController.Config config;
        long routeStartElapsedMs;
        final PrintWriter log;
        final File logFile;
        int injected;
        int routeSeq;
        long lastNanos;
        Location origin;
        Location lastFix;
        int lastSeq;
        boolean finished;

        RunState(FeedController.Config config, long routeStartElapsedMs, PrintWriter log, File logFile) {
            this.config = config;
            this.routeStartElapsedMs = routeStartElapsedMs;
            this.log = log;
            this.logFile = logFile;
        }
    }

    private final Handler timer = new Handler(Looper.getMainLooper());
    private final Runnable tickRunnable = this::tick;
    private LocationManager manager;
    private boolean registered;
    private RunState state;
    private PowerManager.WakeLock wakeLock;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            if (state != null) {
                finish("STOP_REQUESTED");
            } else {
                // A hard-killed previous run can leave its test provider registered;
                // STOP in a fresh process removes it with this package's mock app-op.
                if (manager == null) {
                    manager = getSystemService(LocationManager.class);
                }
                cleanupProvider();
                stopSelfResult(startId);
            }
            return START_NOT_STICKY;
        }
        if (registered && state != null) {
            // Continue from the previous injected position, keeping the provider alive.
            if (ACTION_START.equals(action) && intent != null) {
                try {
                    FeedController.Config next = FeedController.Config.fromBase64(
                        intent.getStringExtra(EXTRA_CONFIG_B64)
                    );
                    String previousRouteId = state.config.routeId;
                    if (state.lastFix == null) throw new IllegalStateException("No origin fix");
                    state.origin = state.lastFix;
                    state.config = next;
                    state.routeStartElapsedMs = SystemClock.elapsedRealtime();
                    state.routeSeq = 0;
                    JSONObject marker = new JSONObject();
                    marker.put("kind", "next_leg");
                    marker.put("source", "sim-location");
                    marker.put("routeId", next.routeId);
                    marker.put("previousRouteId", previousRouteId);
                    marker.put("elapsedRealtimeNanos", SystemClock.elapsedRealtimeNanos());
                    marker.put("wallTimeMs", System.currentTimeMillis());
                    state.log.println(marker.toString());
                    state.log.flush();
                    writeStatus("RUNNING", null);
                    // Every START arrives through startForegroundService(); satisfy the
                    // contract again on reposition so Android never tears the service down.
                    startFeedForeground(next);
                    timer.removeCallbacks(tickRunnable);
                    timer.postDelayed(tickRunnable, next.intervalMs);
                } catch (Exception ex) {
                    android.util.Log.e("SimFeed", "Reposition failed", ex);
                }
            }
            return START_NOT_STICKY;
        }
        if (registered || state != null) {
            return START_NOT_STICKY;
        }
        try {
            FeedController.Config config = FeedController.Config.fromBase64(
                intent != null ? intent.getStringExtra(EXTRA_CONFIG_B64) : null
            );
            startFeedForeground(config);
            // Software GPS source must keep its 1 Hz timer running while the screen is off,
            // analogous to GNSS hardware waking the AP for each fix (bounded to 4h).
            PowerManager powerManager = getSystemService(PowerManager.class);
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sim-location:feed");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(4L * 60L * 60L * 1000L);
            manager = getSystemService(LocationManager.class);
            // A hard-killed previous run can leave the test provider registered.
            try {
                manager.removeTestProvider(LocationManager.GPS_PROVIDER);
            } catch (RuntimeException ignored) {}
            manager.addTestProvider(
                LocationManager.GPS_PROVIDER,
                new ProviderProperties.Builder()
                    .setHasSatelliteRequirement(true)
                    .setAccuracy(ProviderProperties.ACCURACY_FINE)
                    .build()
            );
            registered = true;
            manager.setTestProviderEnabled(LocationManager.GPS_PROVIDER, true);

            File logFile = new File(getFilesDir(), "feed.ndjson");
            PrintWriter log = new PrintWriter(
                new OutputStreamWriter(new FileOutputStream(logFile, false), StandardCharsets.UTF_8),
                true
            );
            long startElapsedMs = SystemClock.elapsedRealtime();
            state = new RunState(config, startElapsedMs + config.startDelayMs, log, logFile);
            writeMarker("start", null);
            writeStatus("RUNNING", null);
            timer.postDelayed(tickRunnable, config.startDelayMs);
        } catch (Exception ex) {
            android.util.Log.e("SimFeed", "Cannot start feed", ex);
            writeStatus("FAILED", ex.toString());
            cleanupProvider();
            releaseWakeLock();
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private void startFeedForeground(FeedController.Config config) {
        String channelName = "SIM GPS";
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, channelName, NotificationManager.IMPORTANCE_HIGH
        );
        channel.setShowBadge(false);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        startForeground(
            NOTIFICATION_ID,
            new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("SIM GPS")
                .setContentText("route " + config.routeId)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        );
    }

    private void tick() {
        RunState run = state;
        if (run == null || run.finished) {
            return;
        }
        try {
            long nowElapsed = SystemClock.elapsedRealtime();
            double tSeconds = (nowElapsed - run.routeStartElapsedMs) / 1000.0;
            RoutePlayer.Sample sample = RoutePlayer.sample(run.config, tSeconds, run.origin);
            Location fix = sample.location;
            manager.setTestProviderLocation(LocationManager.GPS_PROVIDER, fix);
            run.injected++;
            run.routeSeq++;
            run.lastNanos = fix.getElapsedRealtimeNanos();
            run.lastFix = fix;
            run.lastSeq = run.injected;
            JSONObject line = new JSONObject();
            line.put("kind", "fix");
            line.put("source", "sim-location");
            line.put("routeId", run.config.routeId);
            line.put("seq", run.injected);
            line.put("elapsedRealtimeNanos", fix.getElapsedRealtimeNanos());
            line.put("wallTimeMs", fix.getTime());
            line.put("lat", fix.getLatitude());
            line.put("lng", fix.getLongitude());
            line.put("accuracy", fix.getAccuracy());
            line.put("routeT", sample.routeTSeconds);
            line.put("moving", sample.moving);
            line.put("speedMps", sample.speedMps);
            line.put("distanceMeters", sample.distanceMeters);
            line.put("shape", run.config.shape);
            run.log.println(line.toString());
            run.log.flush();

            if (nowElapsed - run.routeStartElapsedMs >= run.config.durationMs) {
                finish("DURATION_REACHED");
                return;
            }
            long due = nowElapsed + run.config.intervalMs;
            long delay = Math.max(0L, due - SystemClock.elapsedRealtime());
            timer.postDelayed(tickRunnable, delay);
        } catch (Exception ex) {
            android.util.Log.e("SimFeed", "Feed tick failed", ex);
            finish("FEED_ERROR:" + ex.getClass().getSimpleName());
        }
    }

    private void writeMarker(String kind, String reason) throws Exception {
        RunState run = state;
        if (run == null) {
            return;
        }
        JSONObject line = new JSONObject();
        line.put("kind", kind);
        line.put("source", "sim-location");
        line.put("routeId", run.config.routeId);
        line.put("elapsedRealtimeNanos", SystemClock.elapsedRealtimeNanos());
        line.put("wallTimeMs", System.currentTimeMillis());
        if (reason != null) {
            line.put("reason", reason);
        }
        run.log.println(line.toString());
        run.log.flush();
    }

    private void writeStatus(String status, String reason) {
        RunState run = state;
        if (run == null) {
            return;
        }
        try {
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("reason", reason != null ? reason : JSONObject.NULL);
            o.put("source", "sim-location");
            o.put("routeId", run.config.routeId);
            o.put("config", new JSONObject(run.config.toStatusJson()));
            o.put("startElapsedMs", run.routeStartElapsedMs);
            o.put("injected", run.injected);
            o.put("lastElapsedRealtimeNanos", run.lastNanos);
            o.put("updatedWallTimeMs", System.currentTimeMillis());
            File target = new File(getFilesDir(), "feed-status.json");
            try (FileOutputStream out = new FileOutputStream(target, false)) {
                out.write(o.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    private void finish(String reason) {
        RunState run = state;
        if (run == null || run.finished) {
            return;
        }
        run.finished = true;
        timer.removeCallbacksAndMessages(null);
        try {
            writeMarker("stop", reason);
        } catch (Exception ignored) {}
        writeStatus("STOPPED", reason);
        try {
            run.log.close();
        } catch (RuntimeException ignored) {}
        cleanupProvider();
        releaseWakeLock();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException ignored) {}
        try {
            getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
        } catch (RuntimeException ignored) {}
        stopSelf();
    }

    private void releaseWakeLock() {
        PowerManager.WakeLock lock = wakeLock;
        wakeLock = null;
        if (lock != null) {
            try {
                if (lock.isHeld()) lock.release();
            } catch (RuntimeException ignored) {}
        }
    }

    private void cleanupProvider() {
        if (manager != null) {
            if (registered) {
                try {
                    manager.setTestProviderEnabled(LocationManager.GPS_PROVIDER, false);
                } catch (RuntimeException ignored) {}
            }
            try {
                manager.removeTestProvider(LocationManager.GPS_PROVIDER);
            } catch (RuntimeException ignored) {}
        }
        registered = false;
    }

    @Override
    public void onDestroy() {
        timer.removeCallbacksAndMessages(null);
        RunState run = state;
        if (run != null && !run.finished) {
            run.finished = true;
            try {
                writeMarker("stop", "SERVICE_DESTROYED");
            } catch (Exception ignored) {}
            writeStatus("STOPPED", "SERVICE_DESTROYED");
            try {
                run.log.close();
            } catch (RuntimeException ignored) {}
        }
        cleanupProvider();
        releaseWakeLock();
        super.onDestroy();
    }
}
