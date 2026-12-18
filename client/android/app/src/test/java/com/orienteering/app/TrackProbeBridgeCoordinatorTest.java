package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class TrackProbeBridgeCoordinatorTest {
    private static final long TIMEOUT_MS = 5_000L;

    private static final class FakeScheduler implements TrackProbeBridgeCoordinator.Scheduler {
        Runnable task;
        long delayMs = -1L;
        int scheduleCount;
        boolean cancelled;

        @Override
        public Cancelable schedule(Runnable task, long delayMs) {
            this.task = task;
            this.delayMs = delayMs;
            this.scheduleCount++;
            this.cancelled = false;
            return () -> {
                cancelled = true;
            };
        }

        void fire() {
            if (task != null && !cancelled) {
                task.run();
            }
        }

        void fireEvenIfCancelled() {
            if (task != null) {
                task.run();
            }
        }
    }

    private static final class FakePlatform implements TrackProbeBridgeCoordinator.Platform {
        final List<String> events = new ArrayList<>();
        final List<Long> cancelTimeoutRequests = new ArrayList<>();
        final List<String> stopReasons = new ArrayList<>();
        final List<TrackRecorderController.StopCallback> stopCallbacks = new ArrayList<>();
        int launchCount;
        long lastLaunchRequestId = -1L;
        int lastMinTimeMs = -1;
        float lastMinDistanceM = -1f;
        RuntimeException launchError;
        boolean ackSynchronously;
        boolean ackSynchronouslyStarted = true;
        TrackProbeBridgeCoordinator coordinator;

        @Override
        public void launchStart(long requestId, int minTimeMs, float minDistanceM) {
            launchCount++;
            lastLaunchRequestId = requestId;
            lastMinTimeMs = minTimeMs;
            lastMinDistanceM = minDistanceM;
            events.add("launch:" + requestId);
            if (launchError != null) {
                throw launchError;
            }
            if (ackSynchronously && coordinator != null) {
                coordinator.onServiceStartAck(requestId, ackSynchronouslyStarted, null, false);
            }
        }

        @Override
        public void cancelStartOnTimeout(long requestId) {
            cancelTimeoutRequests.add(requestId);
            events.add("cancelTimeout:" + requestId);
        }

        @Override
        public void requestStop(String reason, TrackRecorderController.StopCallback callback) {
            stopReasons.add(reason);
            stopCallbacks.add(callback);
            events.add("stopRequest:" + reason);
        }

        void completeStop(int index, TrackRecorderController.StopResult result) {
            stopCallbacks.get(index).onStopped(result);
        }
    }

    private static TrackRecorderController.StopResult stopResult(boolean stopped, String reason) {
        return new TrackRecorderController.StopResult(
            stopped,
            stopped ? TrackRecorderController.State.STOPPED : TrackRecorderController.State.IDLE,
            reason,
            "bc-7",
            "tracks/track-bc-7.ndjson",
            stopped ? 1 : 0,
            stopped ? TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH : null,
            null
        );
    }

    private static String formatStartResult(boolean started, String reason, boolean alreadyRunning) {
        return started + ":" + reason + ":" + alreadyRunning;
    }

    @Test
    public void overlappingStartsCoalesceIntoOneLaunchAndShareResult() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> first = new ArrayList<>();
        List<String> second = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            first.add(formatStartResult(started, reason, alreadyRunning))
        );
        coordinator.start(500, 2f, (started, reason, alreadyRunning) ->
            second.add(formatStartResult(started, reason, alreadyRunning))
        );

        assertEquals(1, platform.launchCount);
        assertEquals(1L, platform.lastLaunchRequestId);
        assertEquals(1_000, platform.lastMinTimeMs);
        assertEquals(TIMEOUT_MS, scheduler.delayMs);
        assertTrue(first.isEmpty());
        assertTrue(second.isEmpty());

        coordinator.onServiceStartAck(1L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), first);
        assertEquals(Arrays.asList("true:null:false"), second);
        assertTrue(scheduler.cancelled);

        // A late timeout for the already-settled start must not cancel or stop.
        scheduler.fireEvenIfCancelled();
        assertTrue(platform.cancelTimeoutRequests.isEmpty());
        assertTrue(platform.stopReasons.isEmpty());
        assertTrue(platform.events.equals(Arrays.asList("launch:1")));
    }

    @Test
    public void startTimeoutCancelsOnlyItsOwnLaunchAndStaleAckIsIgnored() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> first = new ArrayList<>();
        List<String> second = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            first.add(formatStartResult(started, reason, alreadyRunning))
        );
        final Runnable firstTimeout = scheduler.task;
        scheduler.fire();

        assertEquals(Arrays.asList("false:START_TIMEOUT:false"), first);
        assertEquals(Arrays.asList(1L), platform.cancelTimeoutRequests);
        assertTrue(platform.stopReasons.isEmpty());

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            second.add(formatStartResult(started, reason, alreadyRunning))
        );
        assertEquals(2, platform.launchCount);
        assertEquals(2L, platform.lastLaunchRequestId);

        // Late service ack for the expired request must not settle the new one.
        coordinator.onServiceStartAck(1L, true, null, false);
        assertTrue(second.isEmpty());
        // Late timeout of the expired request must not cancel the new launch.
        firstTimeout.run();
        assertEquals(Arrays.asList(1L), platform.cancelTimeoutRequests);
        assertEquals(Arrays.asList("launch:1", "cancelTimeout:1", "launch:2"), platform.events);

        coordinator.onServiceStartAck(2L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), second);
        assertEquals(Arrays.asList(1L), platform.cancelTimeoutRequests);
    }

    @Test
    public void stopDuringPendingStartWaitsThenStopsTheStartedService() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> startResults = new ArrayList<>();
        List<TrackRecorderController.StopResult> stopResults = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            startResults.add(formatStartResult(started, reason, alreadyRunning))
        );
        coordinator.stop(TrackRecorderController.REASON_USER_STOP, stopResults::add);

        assertTrue(startResults.isEmpty());
        assertTrue(platform.stopReasons.isEmpty());

        coordinator.onServiceStartAck(1L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), startResults);
        assertEquals(Arrays.asList(TrackRecorderController.REASON_USER_STOP), platform.stopReasons);
        assertEquals(1, platform.stopCallbacks.size());
        assertTrue(stopResults.isEmpty());

        platform.completeStop(
            0,
            stopResult(true, TrackRecorderController.REASON_USER_STOP)
        );
        assertEquals(1, stopResults.size());
        assertTrue(stopResults.get(0).stopped);
        assertEquals(TrackRecorderController.REASON_USER_STOP, stopResults.get(0).reason);
    }

    @Test
    public void stopQueuedBehindFailedStartStillRunsAndReportsInactive() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> startResults = new ArrayList<>();
        List<TrackRecorderController.StopResult> stopResults = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            startResults.add(formatStartResult(started, reason, alreadyRunning))
        );
        coordinator.stop(TrackRecorderController.REASON_USER_STOP, stopResults::add);

        coordinator.onServiceStartAck(
            1L,
            false,
            TrackRecorderGate.REASON_ACTIVITY_NOT_VISIBLE,
            false
        );

        assertEquals(
            Arrays.asList("false:ACTIVITY_NOT_VISIBLE:false"),
            startResults
        );
        assertEquals(Arrays.asList(TrackRecorderController.REASON_USER_STOP), platform.stopReasons);
        assertTrue(stopResults.isEmpty());

        platform.completeStop(0, stopResult(false, TrackRecorderController.REASON_NOT_RUNNING));
        assertEquals(1, stopResults.size());
        assertFalse(stopResults.get(0).stopped);
        assertEquals(TrackRecorderController.REASON_NOT_RUNNING, stopResults.get(0).reason);
    }

    @Test
    public void stopQueuedBehindStartTimeoutRunsAfterExpiredLaunchIsCancelled() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> startResults = new ArrayList<>();
        List<TrackRecorderController.StopResult> stopResults = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            startResults.add(formatStartResult(started, reason, alreadyRunning))
        );
        coordinator.stop(TrackRecorderController.REASON_USER_STOP, stopResults::add);
        scheduler.fire();

        assertEquals(Arrays.asList("false:START_TIMEOUT:false"), startResults);
        assertEquals(Arrays.asList(1L), platform.cancelTimeoutRequests);
        assertEquals(
            Arrays.asList("launch:1", "cancelTimeout:1", "stopRequest:USER_STOP"),
            platform.events
        );
        assertTrue(stopResults.isEmpty());

        platform.completeStop(0, stopResult(false, TrackRecorderController.REASON_NOT_RUNNING));
        assertEquals(1, stopResults.size());
        assertFalse(stopResults.get(0).stopped);
    }

    @Test
    public void concurrentStopsAreSerializedInOrder() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> completionOrder = new ArrayList<>();

        coordinator.stop("FIRST", result -> completionOrder.add("first"));
        assertEquals(1, platform.stopReasons.size());
        coordinator.stop("SECOND", result -> completionOrder.add("second"));
        assertEquals(1, platform.stopReasons.size());

        platform.completeStop(0, stopResult(false, TrackRecorderController.REASON_NOT_RUNNING));
        assertEquals(Arrays.asList("FIRST", "SECOND"), platform.stopReasons);
        assertEquals(Arrays.asList("first"), completionOrder);

        platform.completeStop(1, stopResult(false, TrackRecorderController.REASON_NOT_RUNNING));
        assertEquals(Arrays.asList("first", "second"), completionOrder);
    }

    @Test
    public void startQueuedDuringStopLaunchesOnlyAfterStopCompletes() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> startResults = new ArrayList<>();

        coordinator.stop(TrackRecorderController.REASON_USER_STOP, result -> {});
        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            startResults.add(formatStartResult(started, reason, alreadyRunning))
        );

        assertEquals(0, platform.launchCount);
        assertEquals(Arrays.asList(TrackRecorderController.REASON_USER_STOP), platform.stopReasons);

        platform.completeStop(
            0,
            stopResult(true, TrackRecorderController.REASON_USER_STOP)
        );
        assertEquals(1, platform.launchCount);
        assertEquals(1L, platform.lastLaunchRequestId);
        assertTrue(startResults.isEmpty());

        coordinator.onServiceStartAck(1L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), startResults);
    }

    @Test
    public void launchFailureRejectsStartAndNextStartGetsFreshRequestId() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> first = new ArrayList<>();
        List<String> second = new ArrayList<>();
        platform.launchError = new IllegalStateException("boom");

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            first.add(formatStartResult(started, reason, alreadyRunning))
        );

        assertEquals(Arrays.asList("false:START_FAILED:false"), first);
        assertTrue(scheduler.cancelled);
        assertTrue(platform.cancelTimeoutRequests.isEmpty());

        platform.launchError = null;
        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            second.add(formatStartResult(started, reason, alreadyRunning))
        );
        assertEquals(2, platform.launchCount);
        assertEquals(2L, platform.lastLaunchRequestId);

        coordinator.onServiceStartAck(2L, true, null, true);
        assertEquals(Arrays.asList("true:null:true"), second);
    }

    @Test
    public void startQueuedAfterStopDuringPendingStartRunsAfterStopCompletes() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> first = new ArrayList<>();
        List<String> second = new ArrayList<>();
        List<TrackRecorderController.StopResult> stopResults = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            first.add(formatStartResult(started, reason, alreadyRunning))
        );
        coordinator.stop(TrackRecorderController.REASON_USER_STOP, stopResults::add);
        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            second.add(formatStartResult(started, reason, alreadyRunning))
        );

        assertEquals(1, platform.launchCount);
        coordinator.onServiceStartAck(1L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), first);
        assertEquals(Arrays.asList(TrackRecorderController.REASON_USER_STOP), platform.stopReasons);
        assertTrue(second.isEmpty());
        assertEquals(1, platform.launchCount);

        platform.completeStop(
            0,
            stopResult(true, TrackRecorderController.REASON_USER_STOP)
        );
        assertEquals(1, stopResults.size());
        assertEquals(2, platform.launchCount);
        assertEquals(2L, platform.lastLaunchRequestId);
        assertTrue(second.isEmpty());

        coordinator.onServiceStartAck(2L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), second);
    }

    @Test
    public void synchronousAckInsideLaunchCompletesOnceWithoutDeadlock() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        platform.coordinator = coordinator;
        platform.ackSynchronously = true;
        List<String> results = new ArrayList<>();

        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            results.add(formatStartResult(started, reason, alreadyRunning))
        );

        assertEquals(1, platform.launchCount);
        assertEquals(Arrays.asList("true:null:false"), results);
        assertTrue(scheduler.cancelled);
        scheduler.fireEvenIfCancelled();
        assertEquals(1, results.size());
        assertTrue(platform.cancelTimeoutRequests.isEmpty());
    }

    @Test
    public void startTriggeredFromStopCallbackRunsAfterStopCompletes() {
        FakePlatform platform = new FakePlatform();
        FakeScheduler scheduler = new FakeScheduler();
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            scheduler,
            TIMEOUT_MS
        );
        List<String> startResults = new ArrayList<>();

        coordinator.stop(TrackRecorderController.REASON_USER_STOP, result ->
            coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
                startResults.add(formatStartResult(started, reason, alreadyRunning))
            )
        );
        assertEquals(0, platform.launchCount);

        platform.completeStop(
            0,
            stopResult(true, TrackRecorderController.REASON_USER_STOP)
        );
        assertEquals(1, platform.launchCount);
        assertEquals(1L, platform.lastLaunchRequestId);

        coordinator.onServiceStartAck(1L, true, null, false);
        assertEquals(Arrays.asList("true:null:false"), startResults);
    }
}
