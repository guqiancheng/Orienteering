package com.orienteering.app;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure Java state machine and safe-stop coordinator for the track probe.
 *
 * Android's {@code TrackRecorderService} supplies the platform callbacks
 * (location unregister, notification removal, stopSelf) while this class owns
 * the 6h timeout, segment lifecycle, stop-reason persistence and ordered stop
 * cleanup, so all of that is deterministically testable on a PC JVM.
 */
final class TrackRecorderController {
    static final long AUTO_STOP_TIMEOUT_MS = 6L * 60L * 60L * 1000L;
    private static final long AUTO_STOP_TIMEOUT_NANOS = AUTO_STOP_TIMEOUT_MS * 1_000_000L;

    static final String REASON_USER_STOP = "USER_STOP";
    static final String REASON_AUTO_STOP_6H = "AUTO_STOP_6H";
    static final String REASON_SERVICE_DESTROYED = "SERVICE_DESTROYED";
    static final String REASON_START_FAILED = "START_FAILED";
    static final String REASON_WRITE_FAILED = "WRITE_FAILED";
    static final String REASON_NOT_RUNNING = "NOT_RUNNING";

    private static final int MAX_STOP_REASON_LENGTH = 64;

    enum State {
        IDLE,
        RUNNING,
        STOPPING,
        STOPPED
    }

    interface Scheduler {
        Cancelable schedule(Runnable task, long delayMs);

        interface Cancelable {
            void cancel();
        }
    }

    interface Platform {
        void unregisterLocationListener();
        void removeForegroundNotification();
        void stopSelf();
    }

    interface StopCallback {
        void onStopped(StopResult result);
    }

    static final class StopResult {
        final boolean stopped;
        final State state;
        final String reason;
        final String bootId;
        final String segmentFile;
        final int pointCount;
        final String stopRecordFile;
        final String error;

        StopResult(
            boolean stopped,
            State state,
            String reason,
            String bootId,
            String segmentFile,
            int pointCount,
            String stopRecordFile,
            String error
        ) {
            this.stopped = stopped;
            this.state = state;
            this.reason = reason;
            this.bootId = bootId;
            this.segmentFile = segmentFile;
            this.pointCount = pointCount;
            this.stopRecordFile = stopRecordFile;
            this.error = error;
        }
    }

    static final class Snapshot {
        final State state;
        final boolean recording;
        final String bootId;
        final String segmentFile;
        final int pointCount;
        final String stopReason;
        final String stopRecordFile;

        Snapshot(
            State state,
            boolean recording,
            String bootId,
            String segmentFile,
            int pointCount,
            String stopReason,
            String stopRecordFile
        ) {
            this.state = state;
            this.recording = recording;
            this.bootId = bootId;
            this.segmentFile = segmentFile;
            this.pointCount = pointCount;
            this.stopReason = stopReason;
            this.stopRecordFile = stopRecordFile;
        }
    }

    private final Platform platform;
    private final Scheduler scheduler;
    private final File dataDir;
    private final Object lock = new Object();
    private final List<StopCallback> pendingStopCallbacks = new ArrayList<>();

    private State state = State.IDLE;
    private TrackSegmentWriter writer;
    private String bootId;
    private String segmentFile;
    private long startedElapsedRealtimeNanos;
    private int pointCount;
    private String stopReason;
    private Scheduler.Cancelable autoStopTimer;
    private StopResult lastStopResult;

    TrackRecorderController(Platform platform, Scheduler scheduler, File dataDir) {
        if (platform == null || scheduler == null || dataDir == null) {
            throw new IllegalArgumentException("platform, scheduler and dataDir are required");
        }
        this.platform = platform;
        this.scheduler = scheduler;
        this.dataDir = dataDir;
    }

    /**
     * Opens a fresh segment and arms the 6h timeout. Returns false when a
     * session is already running or stopping.
     */
    boolean start(String bootId, long startedElapsedRealtimeNanos, long wallClockMs) throws IOException {
        synchronized (lock) {
            if (state == State.RUNNING || state == State.STOPPING) {
                return false;
            }
            TrackSegmentWriter newWriter = TrackSegmentWriter.open(
                dataDir,
                bootId,
                startedElapsedRealtimeNanos,
                wallClockMs
            );
            this.writer = newWriter;
            this.bootId = newWriter.getBootId();
            this.segmentFile = newWriter.getRelativePath();
            this.startedElapsedRealtimeNanos = startedElapsedRealtimeNanos;
            this.pointCount = 0;
            this.stopReason = null;
            TrackSegmentWriter.clearStopRecord(dataDir);
            this.lastStopResult = null;
            this.state = State.RUNNING;
            try {
                this.autoStopTimer = scheduler.schedule(
                    () -> stop(REASON_AUTO_STOP_6H, null),
                    AUTO_STOP_TIMEOUT_MS
                );
            } catch (RuntimeException error) {
                this.autoStopTimer = null;
                this.writer = null;
                this.segmentFile = null;
                this.state = State.IDLE;
                try {
                    newWriter.close();
                } catch (IOException ignored) {}
                throw error;
            }
            return true;
        }
    }

    boolean append(TrackSegmentWriter.TrackPoint point) {
        TrackSegmentWriter activeWriter;
        final boolean deadlineReached;
        synchronized (lock) {
            if (state != State.RUNNING || writer == null) {
                return false;
            }
            deadlineReached = point != null
                && point.elapsedRealtimeNanos >= startedElapsedRealtimeNanos + AUTO_STOP_TIMEOUT_NANOS;
            if (deadlineReached) {
                activeWriter = null;
            } else {
                activeWriter = writer;
            }
        }
        if (deadlineReached) {
            // Handler.postDelayed uses uptime and can slip during deep sleep;
            // an arriving fix past the 6h monotonic deadline stops immediately.
            stop(REASON_AUTO_STOP_6H, null);
            return false;
        }
        try {
            boolean appended = activeWriter.append(point);
            if (appended) {
                synchronized (lock) {
                    if (writer == activeWriter) {
                        pointCount = activeWriter.getPointCount();
                    }
                }
            }
            return appended;
        } catch (IOException error) {
            stop(REASON_WRITE_FAILED, null);
            return false;
        }
    }

    /**
     * Requests a safe stop. The callback (when supplied) runs only after the
     * listener is unregistered, the writer is flushed and closed, the stop
     * reason is persisted and the foreground notification is removed.
     */
    boolean stop(String reason, StopCallback callback) {
        final String effectiveReason = normalizeStopReason(reason);
        TrackSegmentWriter writerToClose = null;
        List<StopCallback> callbacks = null;
        StopResult notRunning = null;
        synchronized (lock) {
            if (state == State.RUNNING) {
                state = State.STOPPING;
                stopReason = effectiveReason;
                if (autoStopTimer != null) {
                    autoStopTimer.cancel();
                    autoStopTimer = null;
                }
                writerToClose = writer;
                if (callback != null) {
                    pendingStopCallbacks.add(callback);
                }
                callbacks = new ArrayList<>(pendingStopCallbacks);
                pendingStopCallbacks.clear();
            } else if (state == State.STOPPING) {
                if (callback != null) {
                    pendingStopCallbacks.add(callback);
                }
                return true;
            } else {
                notRunning = inactiveStopResultLocked();
            }
        }

        if (notRunning != null) {
            if (callback != null) {
                callback.onStopped(notRunning);
            }
            return false;
        }

        final TrackSegmentWriter activeWriter = writerToClose;
        final int points = activeWriter != null ? activeWriter.getPointCount() : 0;
        final TrackSegmentWriter.StopRecord record = new TrackSegmentWriter.StopRecord(
            effectiveReason,
            bootId,
            segmentFile,
            points,
            System.currentTimeMillis(),
            startedElapsedRealtimeNanos
        );
        final Exception[] firstError = new Exception[1];
        TrackRecorderStopSequence.run(
            new TrackRecorderStopSequence.Resources() {
                @Override
                public void unregisterLocationListener() {
                    platform.unregisterLocationListener();
                }

                @Override
                public void flushWriter() throws Exception {
                    if (activeWriter != null) {
                        activeWriter.flush();
                    }
                }

                @Override
                public void closeWriter() throws Exception {
                    if (activeWriter != null) {
                        activeWriter.close();
                    }
                }

                @Override
                public void persistStopReason() throws Exception {
                    TrackSegmentWriter.writeStopRecord(dataDir, record);
                }

                @Override
                public void removeForegroundNotification() {
                    platform.removeForegroundNotification();
                }
            },
            error -> firstError[0] = error
        );

        final StopResult result = new StopResult(
            true,
            State.STOPPED,
            effectiveReason,
            bootId,
            segmentFile,
            points,
            TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH,
            errorMessage(firstError[0])
        );
        List<StopCallback> lateCallbacks = null;
        synchronized (lock) {
            writer = null;
            state = State.STOPPED;
            stopReason = effectiveReason;
            pointCount = points;
            lastStopResult = result;
            if (!pendingStopCallbacks.isEmpty()) {
                lateCallbacks = new ArrayList<>(pendingStopCallbacks);
                pendingStopCallbacks.clear();
            }
        }
        if (lateCallbacks != null) {
            if (callbacks == null) {
                callbacks = new ArrayList<>();
            }
            callbacks.addAll(lateCallbacks);
        }

        // Ask the platform to stop the service before resolving JS callbacks,
        // so an immediate re-start from a stop callback cannot be torn down by
        // the previous session's deferred stopSelf().
        try {
            platform.stopSelf();
        } finally {
            if (callbacks != null) {
                for (StopCallback pending : callbacks) {
                    try {
                        pending.onStopped(result);
                    } catch (RuntimeException ignored) {}
                }
            }
        }
        return true;
    }

    State getState() {
        synchronized (lock) {
            return state;
        }
    }

    boolean isActive() {
        synchronized (lock) {
            return state == State.RUNNING || state == State.STOPPING;
        }
    }

    Snapshot snapshot() {
        synchronized (lock) {
            if (state == State.RUNNING || state == State.STOPPING) {
                int points = writer != null ? writer.getPointCount() : pointCount;
                return new Snapshot(
                    state,
                    state == State.RUNNING,
                    bootId,
                    segmentFile,
                    points,
                    state == State.STOPPING ? stopReason : null,
                    TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH
                );
            }
            if (state == State.STOPPED && lastStopResult != null) {
                return new Snapshot(
                    State.STOPPED,
                    false,
                    lastStopResult.bootId,
                    lastStopResult.segmentFile,
                    lastStopResult.pointCount,
                    lastStopResult.reason,
                    TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH
                );
            }
            TrackSegmentWriter.StopRecord persisted = TrackSegmentWriter.readStopRecord(dataDir);
            if (persisted != null) {
                return snapshotFromStopRecord(persisted);
            }
            return new Snapshot(State.IDLE, false, null, null, 0, null, null);
        }
    }

    static Snapshot snapshotFromStopRecord(TrackSegmentWriter.StopRecord record) {
        return new Snapshot(
            State.STOPPED,
            false,
            record.bootId,
            record.segmentFile,
            record.pointCount,
            record.reason,
            TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH
        );
    }

    static Snapshot idleSnapshot() {
        return new Snapshot(State.IDLE, false, null, null, 0, null, null);
    }

    static StopResult inactiveStopResult(File dataDir) {
        TrackSegmentWriter.StopRecord persisted = TrackSegmentWriter.readStopRecord(dataDir);
        if (persisted != null) {
            return new StopResult(
                false,
                State.STOPPED,
                REASON_NOT_RUNNING,
                persisted.bootId,
                persisted.segmentFile,
                persisted.pointCount,
                TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH,
                null
            );
        }
        return new StopResult(false, State.IDLE, REASON_NOT_RUNNING, null, null, 0, null, null);
    }

    private StopResult inactiveStopResultLocked() {
        if (lastStopResult != null) {
            return new StopResult(
                false,
                State.STOPPED,
                REASON_NOT_RUNNING,
                lastStopResult.bootId,
                lastStopResult.segmentFile,
                lastStopResult.pointCount,
                TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH,
                null
            );
        }
        return inactiveStopResult(dataDir);
    }

    private static String normalizeStopReason(String reason) {
        if (reason == null) {
            return REASON_USER_STOP;
        }
        String trimmed = reason.trim();
        if (trimmed.isEmpty()) {
            return REASON_USER_STOP;
        }
        return trimmed.length() > MAX_STOP_REASON_LENGTH
            ? trimmed.substring(0, MAX_STOP_REASON_LENGTH)
            : trimmed;
    }

    private static String errorMessage(Exception error) {
        if (error == null) {
            return null;
        }
        String message = error.getMessage();
        return message == null || message.trim().isEmpty()
            ? error.getClass().getSimpleName()
            : error.getClass().getSimpleName() + ": " + message;
    }
}
