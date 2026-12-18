package com.orienteering.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.File;
import java.io.IOException;
import java.util.List;

/**
 * Android 14 (targetSdk 34) location foreground-service probe.
 *
 * The service is only started from the visible MainActivity by NativeGpsPlugin,
 * re-validates every precondition before entering the foreground, records
 * location fixes into a new NDJSON segment, and stops itself after six hours
 * with a persisted reason. All ordering-sensitive stop logic lives in the
 * pure-Java TrackRecorderController so G17/G18 can be verified on the PC layer.
 */
public class TrackRecorderService extends Service {
    static final String ACTION_START = "com.orienteering.app.action.START_TRACK_PROBE";
    static final String EXTRA_MIN_TIME_MS = "minTimeMs";
    static final String EXTRA_MIN_DISTANCE_M = "minDistanceM";

    static final long DEFAULT_MIN_TIME_MS = 1_000L;
    static final float DEFAULT_MIN_DISTANCE_M = 0f;
    static final int NOTIFICATION_ID = 0x5452;
    static final String NOTIFICATION_CHANNEL_ID = "track_recorder";
    static final String NOTIFICATION_CHANNEL_NAME = "轨迹记录";
    static final long START_ACK_TIMEOUT_MS = 5_000L;

    private static final double UNKNOWN_ACCURACY_M = 9_999.0;
    private static volatile TrackRecorderService activeInstance;
    private static StartAck pendingStartAck;

    private Handler mainHandler;
    private NotificationManager notificationManager;
    private TrackRecorderController controller;
    private LocationManager locationManager;
    private LocationListener locationListener;

    interface StartAck {
        void onStartResult(boolean started, String reason, boolean alreadyRunning);
    }

    static Intent createStartIntent(Context context, int minTimeMs, float minDistanceM) {
        Intent intent = new Intent(context, TrackRecorderService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_MIN_TIME_MS, Math.max(250L, (long) minTimeMs));
        intent.putExtra(EXTRA_MIN_DISTANCE_M, Math.max(0f, minDistanceM));
        return intent;
    }

    static synchronized void setPendingStartAck(StartAck ack) {
        pendingStartAck = ack;
    }

    static synchronized void clearPendingStartAck(StartAck ack) {
        if (pendingStartAck == ack) {
            pendingStartAck = null;
        }
    }

    private static void notifyStartResult(boolean started, String reason, boolean alreadyRunning) {
        StartAck ack;
        synchronized (TrackRecorderService.class) {
            ack = pendingStartAck;
            pendingStartAck = null;
        }
        if (ack != null) {
            ack.onStartResult(started, reason, alreadyRunning);
        }
    }

    /**
     * Shared gate used by both the bridge (before startForegroundService) and
     * the service itself (before calling startForeground). The bridge passes
     * the visible-activity flag from MainActivity; the service re-reads it.
     */
    static String evaluateStartGate(Context context, boolean activityVisible) {
        if (context == null) {
            return TrackRecorderGate.REASON_ACTIVITY_NOT_VISIBLE;
        }
        boolean fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        boolean coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        boolean notifications = TrackRecorderGate.isNotificationPermissionGranted(
            Build.VERSION.SDK_INT,
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED
        );
        return TrackRecorderGate.checkStart(activityVisible, fine, coarse, notifications);
    }

    static void requestStopFromBridge(
        Context context,
        String reason,
        TrackRecorderController.StopCallback callback
    ) {
        TrackRecorderService service = activeInstance;
        if (service == null) {
            if (callback != null) {
                callback.onStopped(TrackRecorderController.inactiveStopResult(context.getFilesDir()));
            }
            return;
        }
        service.stopFromBridge(reason, callback);
    }

    static TrackRecorderController.Snapshot getStatusSnapshot(Context context) {
        TrackRecorderService service = activeInstance;
        if (service != null && service.controller != null) {
            TrackRecorderController.Snapshot snapshot = service.controller.snapshot();
            if (snapshot.state != TrackRecorderController.State.IDLE) {
                return snapshot;
            }
        }
        TrackSegmentWriter.StopRecord persisted = TrackSegmentWriter.readStopRecord(context.getFilesDir());
        if (persisted != null) {
            return TrackRecorderController.snapshotFromStopRecord(persisted);
        }
        return TrackRecorderController.idleSnapshot();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        mainHandler = new Handler(Looper.getMainLooper());
        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        createNotificationChannel();
        controller = new TrackRecorderController(
            new TrackRecorderController.Platform() {
                @Override
                public void unregisterLocationListener() {
                    TrackRecorderService.this.unregisterLocationListener();
                }

                @Override
                public void removeForegroundNotification() {
                    TrackRecorderService.this.removeForegroundNotification();
                }

                @Override
                public void stopSelf() {
                    TrackRecorderService.this.stopSelf();
                }
            },
            new HandlerScheduler(mainHandler),
            getFilesDir()
        );
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || !ACTION_START.equals(intent.getAction())) {
            notifyStartResult(false, TrackRecorderController.REASON_START_FAILED, false);
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }
        if (controller.isActive()) {
            // A duplicate start must not open a second segment or stop the
            // already-running recording.
            boolean recording = controller.getState() == TrackRecorderController.State.RUNNING;
            notifyStartResult(
                recording,
                recording ? null : TrackRecorderController.REASON_START_FAILED,
                recording
            );
            return START_NOT_STICKY;
        }

        String rejection = evaluateStartGate(this, MainActivity.isActivityVisible());
        if (rejection != null) {
            persistStartFailure(rejection, BootIdentity.getBootId(this), SystemClock.elapsedRealtimeNanos());
            notifyStartResult(false, rejection, false);
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        try {
            startForegroundCompat();
        } catch (RuntimeException error) {
            persistStartFailure(
                TrackRecorderController.REASON_START_FAILED,
                BootIdentity.getBootId(this),
                SystemClock.elapsedRealtimeNanos()
            );
            notifyStartResult(false, TrackRecorderController.REASON_START_FAILED, false);
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        long startedElapsedRealtimeNanos = SystemClock.elapsedRealtimeNanos();
        String bootId = BootIdentity.getBootId(this);
        try {
            boolean started = controller.start(
                bootId,
                startedElapsedRealtimeNanos,
                System.currentTimeMillis()
            );
            if (!started) {
                removeForegroundNotification();
                notifyStartResult(false, TrackRecorderController.REASON_START_FAILED, false);
                stopSelfResult(startId);
                return START_NOT_STICKY;
            }
        } catch (IOException | RuntimeException error) {
            persistStartFailure(
                TrackRecorderController.REASON_START_FAILED,
                bootId,
                startedElapsedRealtimeNanos
            );
            removeForegroundNotification();
            notifyStartResult(false, TrackRecorderController.REASON_START_FAILED, false);
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        if (!registerLocationUpdates(intent)) {
            notifyStartResult(false, TrackRecorderController.REASON_START_FAILED, false);
            controller.stop(TrackRecorderController.REASON_START_FAILED, null);
            return START_NOT_STICKY;
        }
        notifyStartResult(true, null, false);
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (controller != null && controller.isActive()) {
            controller.stop(TrackRecorderController.REASON_SERVICE_DESTROYED, null);
        }
        // Defensive cleanup in case the controller was never active.
        unregisterLocationListener();
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }

    private void stopFromBridge(String reason, final TrackRecorderController.StopCallback callback) {
        Runnable action = () -> {
            if (controller == null) {
                if (callback != null) {
                    callback.onStopped(
                        TrackRecorderController.inactiveStopResult(getFilesDir())
                    );
                }
                return;
            }
            controller.stop(reason, callback);
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
        } else {
            mainHandler.post(action);
        }
    }

    private void startForegroundCompat() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
            NOTIFICATION_CHANNEL_ID,
            NOTIFICATION_CHANNEL_NAME,
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("队员模式连续轨迹记录前台服务");
        channel.setShowBadge(false);
        notificationManager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, launchIntent, pendingFlags);
        return new NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher_foreground)
            .setContentTitle("轨迹记录中")
            .setContentText("正在记录定位轨迹；最长 6 小时后自动停止")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(contentIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build();
    }

    private boolean registerLocationUpdates(Intent intent) {
        LocationManager manager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (manager == null) {
            return false;
        }
        long minTimeMs = Math.max(
            250L,
            intent.getLongExtra(EXTRA_MIN_TIME_MS, DEFAULT_MIN_TIME_MS)
        );
        float minDistanceM = Math.max(
            0f,
            intent.getFloatExtra(EXTRA_MIN_DISTANCE_M, DEFAULT_MIN_DISTANCE_M)
        );
        LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(@NonNull Location location) {
                handleLocation(location);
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
        try {
            List<String> providers = manager.getAllProviders();
            if (providers != null && providers.contains(LocationManager.GPS_PROVIDER)) {
                try {
                    manager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER,
                        minTimeMs,
                        minDistanceM,
                        listener,
                        Looper.getMainLooper()
                    );
                    registeredGps = true;
                } catch (SecurityException | IllegalArgumentException ignored) {}
            }
            if (providers != null && providers.contains(LocationManager.NETWORK_PROVIDER)) {
                try {
                    manager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER,
                        minTimeMs,
                        minDistanceM,
                        listener,
                        Looper.getMainLooper()
                    );
                    registeredNetwork = true;
                } catch (SecurityException | IllegalArgumentException ignored) {}
            }
        } catch (RuntimeException ignored) {}

        if (!registeredGps && !registeredNetwork) {
            return false;
        }
        locationManager = manager;
        locationListener = listener;
        return true;
    }

    private void handleLocation(Location location) {
        if (location == null || controller == null) {
            return;
        }
        double accuracy = location.hasAccuracy()
            ? (double) location.getAccuracy()
            : UNKNOWN_ACCURACY_M;
        long wallTimestamp = location.getTime() > 0L
            ? location.getTime()
            : System.currentTimeMillis();
        TrackSegmentWriter.TrackPoint point = new TrackSegmentWriter.TrackPoint(
            location.getLatitude(),
            location.getLongitude(),
            accuracy,
            wallTimestamp,
            location.getElapsedRealtimeNanos(),
            normalizeProvider(location.getProvider())
        );
        controller.append(point);
    }

    private void unregisterLocationListener() {
        LocationManager manager = locationManager;
        LocationListener listener = locationListener;
        locationManager = null;
        locationListener = null;
        if (manager != null && listener != null) {
            try {
                manager.removeUpdates(listener);
            } catch (SecurityException | IllegalArgumentException ignored) {}
        }
    }

    private void removeForegroundNotification() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (RuntimeException ignored) {}
        try {
            if (notificationManager != null) {
                notificationManager.cancel(NOTIFICATION_ID);
            }
        } catch (RuntimeException ignored) {}
    }

    private void persistStartFailure(String reason, String bootId, long startedElapsedRealtimeNanos) {
        try {
            TrackSegmentWriter.writeStopRecord(
                getFilesDir(),
                new TrackSegmentWriter.StopRecord(
                    reason,
                    bootId,
                    null,
                    0,
                    System.currentTimeMillis(),
                    startedElapsedRealtimeNanos
                )
            );
        } catch (IOException | RuntimeException ignored) {}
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

    private static final class HandlerScheduler implements TrackRecorderController.Scheduler {
        private final Handler handler;

        HandlerScheduler(Handler handler) {
            this.handler = handler;
        }

        @Override
        public Cancelable schedule(Runnable task, long delayMs) {
            handler.postDelayed(task, delayMs);
            return () -> handler.removeCallbacks(task);
        }
    }
}
