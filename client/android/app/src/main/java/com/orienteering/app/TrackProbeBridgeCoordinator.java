package com.orienteering.app;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;

/**
 * Pure-Java request coordinator between the Capacitor bridge and the track
 * recorder service.
 *
 * The bridge can receive overlapping start/stop calls before the service has
 * acknowledged a previous start. Requests are serialized: concurrent starts
 * share the single pending launch result, and stops are queued until an
 * in-flight start settles so a timed-out start can only cancel its own launch
 * and never stop a service another call started.
 */
final class TrackProbeBridgeCoordinator {
    static final String REASON_START_TIMEOUT = "START_TIMEOUT";
    static final String REASON_START_FAILED = "START_FAILED";

    interface Scheduler {
        Cancelable schedule(Runnable task, long delayMs);

        interface Cancelable {
            void cancel();
        }
    }

    interface Platform {
        void launchStart(long requestId, int minTimeMs, float minDistanceM);
        void cancelStartOnTimeout(long requestId);
        void requestStop(String reason, TrackRecorderController.StopCallback callback);
    }

    interface StartCallback {
        void onStartResult(boolean started, String reason, boolean alreadyRunning);
    }

    private static final class StartRequest {
        final int minTimeMs;
        final float minDistanceM;
        final StartCallback callback;

        StartRequest(int minTimeMs, float minDistanceM, StartCallback callback) {
            this.minTimeMs = minTimeMs;
            this.minDistanceM = minDistanceM;
            this.callback = callback;
        }
    }

    private static final class StopRequest {
        final String reason;
        final TrackRecorderController.StopCallback callback;

        StopRequest(String reason, TrackRecorderController.StopCallback callback) {
            this.reason = reason;
            this.callback = callback;
        }
    }

    private static final class ActiveStart {
        final long requestId;
        final List<StartCallback> callbacks = new ArrayList<>();
        Scheduler.Cancelable timeout;
        boolean settled;

        ActiveStart(long requestId) {
            this.requestId = requestId;
        }
    }

    private static final class ActiveStop {
        final TrackRecorderController.StopCallback callback;
        boolean completed;

        ActiveStop(TrackRecorderController.StopCallback callback) {
            this.callback = callback;
        }
    }

    private final Platform platform;
    private final Scheduler scheduler;
    private final long startAckTimeoutMs;
    private final Object lock = new Object();
    private final Deque<Object> queue = new ArrayDeque<>();

    private ActiveStart activeStart;
    private ActiveStop activeStop;
    private long nextRequestId;
    private boolean pumping;

    TrackProbeBridgeCoordinator(Platform platform, Scheduler scheduler, long startAckTimeoutMs) {
        if (platform == null || scheduler == null) {
            throw new IllegalArgumentException("platform and scheduler are required");
        }
        if (startAckTimeoutMs <= 0L) {
            throw new IllegalArgumentException("startAckTimeoutMs must be positive");
        }
        this.platform = platform;
        this.scheduler = scheduler;
        this.startAckTimeoutMs = startAckTimeoutMs;
    }

    /**
     * Requests a start. When a launch is already in flight the callback joins
     * the pending result instead of overwriting its acknowledgement.
     */
    void start(int minTimeMs, float minDistanceM, StartCallback callback) {
        synchronized (lock) {
            if (activeStart != null && !hasQueuedStopLocked()) {
                activeStart.callbacks.add(callback);
                return;
            }
            queue.addLast(new StartRequest(minTimeMs, minDistanceM, callback));
        }
        pump();
    }

    private boolean hasQueuedStopLocked() {
        for (Object entry : queue) {
            if (entry instanceof StopRequest) {
                return true;
            }
        }
        return false;
    }

    /**
     * Requests a safe stop. If a start is still in flight the stop waits for
     * that start to settle instead of reporting NOT_RUNNING prematurely.
     */
    void stop(String reason, TrackRecorderController.StopCallback callback) {
        synchronized (lock) {
            queue.addLast(new StopRequest(reason, callback));
        }
        pump();
    }

    /**
     * Called by the bridge when the service reports the start result for a
     * request. Results for stale or already settled requests are ignored.
     */
    void onServiceStartAck(long requestId, boolean started, String reason, boolean alreadyRunning) {
        List<StartCallback> callbacks;
        synchronized (lock) {
            if (activeStart == null || activeStart.requestId != requestId || activeStart.settled) {
                return;
            }
            activeStart.settled = true;
            ActiveStart finished = activeStart;
            activeStart = null;
            cancelTimer(finished.timeout);
            callbacks = new ArrayList<>(finished.callbacks);
        }
        deliverStartResult(callbacks, started, reason, alreadyRunning);
        pump();
    }

    private void onStartTimeout(long requestId) {
        List<StartCallback> callbacks;
        synchronized (lock) {
            if (activeStart == null || activeStart.requestId != requestId || activeStart.settled) {
                return;
            }
            activeStart.settled = true;
            ActiveStart expired = activeStart;
            activeStart = null;
            callbacks = new ArrayList<>(expired.callbacks);
        }
        try {
            platform.cancelStartOnTimeout(requestId);
        } catch (RuntimeException ignored) {}
        deliverStartResult(callbacks, false, REASON_START_TIMEOUT, false);
        pump();
    }

    private void onStartLaunchFailure(long requestId) {
        List<StartCallback> callbacks;
        synchronized (lock) {
            if (activeStart == null || activeStart.requestId != requestId || activeStart.settled) {
                return;
            }
            activeStart.settled = true;
            ActiveStart failed = activeStart;
            activeStart = null;
            cancelTimer(failed.timeout);
            callbacks = new ArrayList<>(failed.callbacks);
        }
        deliverStartResult(callbacks, false, REASON_START_FAILED, false);
        pump();
    }

    private static void cancelTimer(Scheduler.Cancelable timer) {
        if (timer == null) {
            return;
        }
        try {
            timer.cancel();
        } catch (RuntimeException ignored) {}
    }

    private static void deliverStartResult(
        List<StartCallback> callbacks,
        boolean started,
        String reason,
        boolean alreadyRunning
    ) {
        for (StartCallback callback : callbacks) {
            try {
                callback.onStartResult(started, reason, alreadyRunning);
            } catch (RuntimeException ignored) {}
        }
    }

    private void pump() {
        synchronized (lock) {
            if (pumping) {
                return;
            }
            pumping = true;
        }
        try {
            while (true) {
                Object next;
                synchronized (lock) {
                    if (activeStart != null || activeStop != null || queue.isEmpty()) {
                        return;
                    }
                    next = queue.pollFirst();
                }
                if (next instanceof StartRequest) {
                    beginStart((StartRequest) next);
                } else {
                    beginStop((StopRequest) next);
                }
            }
        } finally {
            synchronized (lock) {
                pumping = false;
            }
        }
    }

    private void beginStart(StartRequest request) {
        final long requestId;
        final ActiveStart active;
        synchronized (lock) {
            requestId = ++nextRequestId;
            active = new ActiveStart(requestId);
            active.callbacks.add(request.callback);
            activeStart = active;
        }
        try {
            Scheduler.Cancelable timeout = scheduler.schedule(
                () -> onStartTimeout(requestId),
                startAckTimeoutMs
            );
            synchronized (lock) {
                if (activeStart == active && !active.settled) {
                    active.timeout = timeout;
                } else {
                    cancelTimer(timeout);
                }
            }
        } catch (RuntimeException error) {
            synchronized (lock) {
                if (activeStart == active) {
                    active.settled = true;
                    activeStart = null;
                }
            }
            deliverStartResult(new ArrayList<>(active.callbacks), false, REASON_START_FAILED, false);
            return;
        }
        try {
            platform.launchStart(requestId, request.minTimeMs, request.minDistanceM);
        } catch (RuntimeException error) {
            onStartLaunchFailure(requestId);
        }
    }

    private void beginStop(StopRequest request) {
        final ActiveStop active = new ActiveStop(request.callback);
        synchronized (lock) {
            activeStop = active;
        }
        try {
            platform.requestStop(request.reason, result -> completeStop(active, request, result));
        } catch (RuntimeException error) {
            String message = error.getMessage();
            completeStop(
                active,
                request,
                new TrackRecorderController.StopResult(
                    false,
                    TrackRecorderController.State.IDLE,
                    TrackRecorderController.REASON_NOT_RUNNING,
                    null,
                    null,
                    0,
                    null,
                    message == null || message.trim().isEmpty()
                        ? error.getClass().getSimpleName()
                        : message
                )
            );
        }
    }

    private void completeStop(
        ActiveStop active,
        StopRequest request,
        TrackRecorderController.StopResult result
    ) {
        synchronized (lock) {
            if (activeStop != active || active.completed) {
                return;
            }
            active.completed = true;
            activeStop = null;
        }
        try {
            if (request.callback != null) {
                request.callback.onStopped(result);
            }
        } finally {
            pump();
        }
    }
}
