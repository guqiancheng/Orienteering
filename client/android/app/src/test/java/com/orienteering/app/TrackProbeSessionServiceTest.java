package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class TrackProbeSessionServiceTest {
    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    private static final class BridgeScheduler implements TrackProbeBridgeCoordinator.Scheduler {
        Runnable task;

        @Override
        public Cancelable schedule(Runnable task, long delayMs) {
            this.task = task;
            return () -> {};
        }

        void fire() {
            if (task != null) {
                task.run();
            }
        }
    }

    private static final class ControllerScheduler implements TrackRecorderController.Scheduler {
        @Override
        public Cancelable scheduleDeadline(long delayMs, DeadlineCallback callback) {
            return () -> {};
        }
    }

    private final class SimulatedServicePlatform implements TrackProbeBridgeCoordinator.Platform {
        final TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        final TrackRecorderController controller;
        final List<String> events = new ArrayList<>();
        TrackProbeBridgeCoordinator coordinator;
        int stopServiceCalls;
        int stopSelfCalls;

        SimulatedServicePlatform(File dataDir) {
            controller = new TrackRecorderController(
                new TrackRecorderController.Platform() {
                    @Override
                    public void unregisterLocationListener() {
                        events.add("unregister");
                    }

                    @Override
                    public void removeForegroundNotification() {
                        events.add("removeNotification");
                    }

                    @Override
                    public void stopSelf() {
                        stopSelfCalls++;
                        events.add("stopSelf");
                        ownership.clearSession();
                    }
                },
                new ControllerScheduler(),
                dataDir
            );
        }

        @Override
        public void launchStart(long requestId, int minTimeMs, float minDistanceM) {
            events.add("launch:" + requestId);
            ownership.registerPendingStart(requestId, (started, reason, alreadyRunning) ->
                coordinator.onServiceStartAck(requestId, started, reason, alreadyRunning)
            );
        }

        @Override
        public void cancelStartOnTimeout(long requestId) {
            events.add("cancelTimeout:" + requestId);
            boolean sessionActive = controller.isActive();
            TrackProbeSessionOwnership.TimeoutOutcome outcome =
                ownership.onStartAckTimeout(requestId, sessionActive);
            if (outcome == TrackProbeSessionOwnership.TimeoutOutcome.CANCEL_IDLE_SERVICE) {
                stopServiceCalls++;
                events.add("stopService");
            }
        }

        @Override
        public void requestStop(
            String reason,
            TrackRecorderController.StopCallback callback
        ) {
            events.add("stopRequest:" + reason);
            controller.stop(reason, callback);
        }

        void deliverStartCommand(long requestId) {
            TrackProbeSessionOwnership.StartDecision decision =
                ownership.decideStart(requestId, controller.isActive());
            events.add("onStartCommand:" + requestId + ":" + decision);
            if (decision == TrackProbeSessionOwnership.StartDecision.STALE_IGNORE) {
                return;
            }
            if (decision == TrackProbeSessionOwnership.StartDecision.STALE_STOP_IDLE) {
                stopServiceCalls++;
                events.add("stopService");
                return;
            }
            if (decision == TrackProbeSessionOwnership.StartDecision.ALREADY_RUNNING) {
                boolean recording =
                    controller.getState() == TrackRecorderController.State.RUNNING;
                TrackProbeSessionOwnership.StartAck ack = ownership.takePendingAck(requestId);
                if (ack != null) {
                    ack.onStartResult(
                        recording,
                        recording ? null : TrackRecorderController.REASON_START_FAILED,
                        recording
                    );
                }
                return;
            }
            try {
                boolean started = controller.start("bc-7", 1_000L, 1_700_000_000_000L);
                TrackProbeSessionOwnership.StartAck ack = ownership.takePendingAck(requestId);
                if (!started) {
                    if (ack != null) {
                        ack.onStartResult(
                            false,
                            TrackRecorderController.REASON_START_FAILED,
                            false
                        );
                    }
                    return;
                }
                ownership.markSessionStarted(requestId);
                if (ack != null) {
                    ack.onStartResult(true, null, false);
                }
            } catch (Exception error) {
                throw new AssertionError(error);
            }
        }
    }

    @Test
    public void duplicateStartTimeoutWhileRecordingKeepsExistingSession() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        BridgeScheduler bridgeScheduler = new BridgeScheduler();
        SimulatedServicePlatform platform = new SimulatedServicePlatform(dataDir);
        TrackProbeBridgeCoordinator coordinator = new TrackProbeBridgeCoordinator(
            platform,
            bridgeScheduler,
            5_000L
        );
        platform.coordinator = coordinator;

        List<String> firstResults = new ArrayList<>();
        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            firstResults.add(started + ":" + reason + ":" + alreadyRunning)
        );
        platform.deliverStartCommand(1L);
        assertEquals(Arrays.asList("true:null:false"), firstResults);
        assertTrue(platform.controller.isActive());
        assertEquals(1L, platform.ownership.getSessionOwnerRequestId());

        // While the first session is recording, a second start is launched but
        // its service acknowledgement is delayed beyond the 5s timeout.
        List<String> duplicateResults = new ArrayList<>();
        coordinator.start(1_000, 0f, (started, reason, alreadyRunning) ->
            duplicateResults.add(started + ":" + reason + ":" + alreadyRunning)
        );
        assertTrue(platform.ownership.hasPendingStart(2L));

        bridgeScheduler.fire();

        assertEquals(Arrays.asList("false:START_TIMEOUT:false"), duplicateResults);
        assertEquals(0, platform.stopServiceCalls);
        assertEquals(0, platform.stopSelfCalls);
        assertTrue(platform.controller.isActive());
        assertEquals(TrackRecorderController.State.RUNNING, platform.controller.getState());
        assertEquals(1L, platform.ownership.getSessionOwnerRequestId());

        // The delayed service command for the expired launch is ignored and
        // the original segment keeps recording.
        platform.deliverStartCommand(2L);
        assertEquals(0, platform.stopServiceCalls);
        assertEquals(0, platform.stopSelfCalls);
        assertTrue(platform.controller.isActive());
        assertEquals(1L, platform.ownership.getSessionOwnerRequestId());

        List<TrackRecorderController.StopResult> stopResults = new ArrayList<>();
        coordinator.stop(TrackRecorderController.REASON_USER_STOP, stopResults::add);
        assertEquals(1, stopResults.size());
        assertTrue(stopResults.get(0).stopped);
        assertEquals(
            TrackProbeSessionOwnership.NO_REQUEST,
            platform.ownership.getSessionOwnerRequestId()
        );
        assertEquals(1, platform.stopSelfCalls);
    }
}
