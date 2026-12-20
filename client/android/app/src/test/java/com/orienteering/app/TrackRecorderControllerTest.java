package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class TrackRecorderControllerTest {
    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    private static class FakeScheduler implements TrackRecorderController.Scheduler {
        DeadlineCallback callback;
        long delayMs = -1L;
        boolean cancelled;
        int scheduleCount;

        @Override
        public Cancelable scheduleDeadline(long delayMs, DeadlineCallback callback) {
            final int generation = ++scheduleCount;
            this.callback = callback;
            this.delayMs = delayMs;
            this.cancelled = false;
            return () -> {
                if (generation == scheduleCount) {
                    cancelled = true;
                }
            };
        }

        void fire(long elapsedRealtimeNanos) {
            if (callback != null && !cancelled) {
                callback.onDeadline(elapsedRealtimeNanos);
            }
        }

        void fireEvenIfCancelled(long elapsedRealtimeNanos) {
            if (callback != null) {
                callback.onDeadline(elapsedRealtimeNanos);
            }
        }
    }

    private static final class RecordingPlatform implements TrackRecorderController.Platform {
        final List<String> calls = new ArrayList<>();
        Runnable onUnregister;
        boolean failUnregister;
        boolean failRemoveNotification;

        @Override
        public void unregisterLocationListener() {
            calls.add("unregisterLocationListener");
            if (onUnregister != null) {
                onUnregister.run();
            }
            if (failUnregister) {
                throw new IllegalStateException("unregister failed");
            }
        }

        @Override
        public void removeForegroundNotification() {
            calls.add("removeForegroundNotification");
            if (failRemoveNotification) {
                throw new IllegalStateException("remove notification failed");
            }
        }

        @Override
        public void stopSelf() {
            calls.add("stopSelf");
        }
    }

    private static TrackSegmentWriter.TrackPoint point(long elapsedRealtimeNanos) {
        return new TrackSegmentWriter.TrackPoint(
            39.9087,
            116.3975,
            6.0,
            1_700_000_000_000L + elapsedRealtimeNanos / 1_000_000L,
            elapsedRealtimeNanos,
            "gps"
        );
    }

    @Test
    public void startsRunningAndSchedulesSixHourAutoStop() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );

        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertEquals(TrackRecorderController.State.RUNNING, controller.getState());
        assertEquals(1, scheduler.scheduleCount);
        assertEquals(
            6L * 60L * 60L * 1000L,
            TrackRecorderController.AUTO_STOP_TIMEOUT_MS
        );
        assertEquals(TrackRecorderController.AUTO_STOP_TIMEOUT_MS, scheduler.delayMs);
        assertTrue(controller.append(point(1_000_000_000L)));
        assertEquals(1, controller.snapshot().pointCount);
        assertTrue(controller.snapshot().recording);
        assertEquals("RUNNING", controller.snapshot().state.name());

        // A second start while running must not open another segment or timer.
        assertFalse(controller.start("bc-8", 2_000L, 1_700_000_001_000L));
        assertEquals(1, scheduler.scheduleCount);
        assertEquals("bc-7", controller.snapshot().bootId);
    }

    @Test
    public void sixHourAutoStopPersistsReasonFlushesClosesAndRemovesNotification() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.append(point(1_000_000_000L)));
        assertTrue(controller.append(point(2_000_000_000L)));
        String segmentFile = controller.snapshot().segmentFile;
        assertNotNull(segmentFile);

        // Simulate the 6h elapsed-realtime deadline wakeup firing.
        scheduler.fire(
            1_000L + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L
        );

        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
        assertFalse(controller.snapshot().recording);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, controller.snapshot().stopReason);
        assertEquals(2, controller.snapshot().pointCount);
        assertTrue(scheduler.cancelled);

        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, record.reason);
        assertEquals("bc-7", record.bootId);
        String publishedSegment = segmentFile.substring(
            0,
            segmentFile.length() - TrackSegmentWriter.ACTIVE_SUFFIX.length()
        ) + TrackSegmentWriter.PUBLISHED_SUFFIX;
        assertEquals(publishedSegment, record.segmentFile);
        assertEquals(2, record.pointCount);
        TrackRecorderController.StopResult inactive = TrackRecorderController.inactiveStopResult(
            dataDir
        );
        assertFalse(inactive.stopped);
        assertEquals(TrackRecorderController.State.STOPPED, inactive.state);
        assertEquals(TrackRecorderController.REASON_NOT_RUNNING, inactive.reason);
        assertEquals(2, inactive.pointCount);

        List<String> lines = Files.readAllLines(
            new File(dataDir, publishedSegment).toPath(),
            StandardCharsets.UTF_8
        );
        assertEquals(2, lines.size());
        assertTrue(lines.get(0).contains("\"bootId\":\"bc-7\""));
        assertTrue(lines.get(0).contains("\"elapsedRealtimeNanos\":1000000000"));
        assertTrue(lines.get(1).contains("\"elapsedRealtimeNanos\":2000000000"));

        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
        // The timer is cancelled and the writer is closed.
        assertFalse(controller.append(point(3_000_000_000L)));
        assertEquals(2, controller.snapshot().pointCount);
    }

    @Test
    public void manualStopCallbackRunsOnlyAfterCleanupPersistenceAndNotificationRemoval() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.append(point(1_000_000_000L)));
        final String segmentFile = controller.snapshot().segmentFile;
        assertNotNull(segmentFile);

        final AtomicReference<TrackRecorderController.StopResult> callbackResult = new AtomicReference<>();
        final AtomicReference<List<String>> platformAtCallback = new AtomicReference<>();
        final AtomicReference<TrackSegmentWriter.StopRecord> recordAtCallback = new AtomicReference<>();
        final AtomicReference<Throwable> deleteAtCallbackError = new AtomicReference<>();
        final AtomicReference<Boolean> segmentDeletedAtCallback = new AtomicReference<>(false);

        boolean accepted = controller.stop(
            TrackRecorderController.REASON_USER_STOP,
            result -> {
                callbackResult.set(result);
                platformAtCallback.set(new ArrayList<>(platform.calls));
                recordAtCallback.set(TrackSegmentWriter.readStopRecord(dataDir));
                try {
                    Files.delete(new File(dataDir, result.segmentFile).toPath());
                    segmentDeletedAtCallback.set(true);
                } catch (Throwable error) {
                    deleteAtCallbackError.set(error);
                }
            }
        );

        assertTrue(accepted);
        assertTrue(scheduler.cancelled);
        assertNull(deleteAtCallbackError.get());
        assertTrue(segmentDeletedAtCallback.get());

        // stopSelf has already been requested and the notification removed.
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platformAtCallback.get()
        );
        TrackSegmentWriter.StopRecord record = recordAtCallback.get();
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_USER_STOP, record.reason);
        assertEquals(1, record.pointCount);
        assertEquals("bc-7", record.bootId);
        String publishedSegment = segmentFile.substring(
            0,
            segmentFile.length() - TrackSegmentWriter.ACTIVE_SUFFIX.length()
        ) + TrackSegmentWriter.PUBLISHED_SUFFIX;
        assertEquals(publishedSegment, record.segmentFile);

        TrackRecorderController.StopResult result = callbackResult.get();
        assertNotNull(result);
        assertTrue(result.stopped);
        assertEquals(TrackRecorderController.State.STOPPED, result.state);
        assertEquals(TrackRecorderController.REASON_USER_STOP, result.reason);
        assertEquals(1, result.pointCount);
        assertEquals("tracks/last-stop.json", result.stopRecordFile);
        assertNull(result.error);
        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
    }

    @Test
    public void stopWhenIdleDoesNotRunCleanupOrClaimAStop() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        final AtomicReference<TrackRecorderController.StopResult> callbackResult = new AtomicReference<>();

        assertFalse(controller.stop(TrackRecorderController.REASON_USER_STOP, callbackResult::set));

        assertNotNull(callbackResult.get());
        assertFalse(callbackResult.get().stopped);
        assertEquals(TrackRecorderController.State.IDLE, callbackResult.get().state);
        assertEquals(TrackRecorderController.REASON_NOT_RUNNING, callbackResult.get().reason);
        assertTrue(platform.calls.isEmpty());
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));
    }

    @Test
    public void normalStopWithoutPointsLeavesNoActiveSegment() throws Exception {
        File dataDir = temporaryFolder.newFolder("empty-stop");
        TrackRecorderController controller = new TrackRecorderController(
            new RecordingPlatform(), new FakeScheduler(), dataDir
        );
        assertTrue(controller.start("bc-empty", 1_000L, 1_700_000_000_000L));
        File active = new File(dataDir, controller.snapshot().segmentFile);
        assertTrue(active.exists());
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        assertFalse(active.exists());
        assertEquals(0, TrackSegmentWriter.readStopRecord(dataDir).pointCount);
        assertNotNull(TrackSegmentWriter.readStopRecord(dataDir));
    }

    @Test
    public void restartAfterStopOpensNewSegmentAndKeepsPreviousSegmentIntact() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );

        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.append(point(1_000_000_000L)));
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        String firstSegment = controller.snapshot().segmentFile;
        String firstContent = new String(
            Files.readAllBytes(new File(dataDir, firstSegment).toPath()),
            StandardCharsets.UTF_8
        );

        assertTrue(controller.start("bc-7", 2_000L, 1_700_000_001_000L));
        assertTrue(controller.append(point(2_000_000_000L)));
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        String secondSegment = controller.snapshot().segmentFile;
        assertNotNull(secondSegment);
        assertNotEquals(firstSegment, secondSegment);

        assertTrue(new File(dataDir, firstSegment).isFile());
        assertTrue(new File(dataDir, secondSegment).isFile());
        assertEquals(
            firstContent,
            new String(
                Files.readAllBytes(new File(dataDir, firstSegment).toPath()),
                StandardCharsets.UTF_8
            )
        );
        assertEquals(
            1,
            Files.readAllLines(new File(dataDir, secondSegment).toPath()).size()
        );
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(secondSegment, record.segmentFile);
        assertEquals(1, record.pointCount);
    }

    @Test
    public void failedStartDoesNotLeaveAnActiveSession() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackRecorderController controller = new TrackRecorderController(
            new RecordingPlatform(),
            new FakeScheduler() {
                @Override
                public Cancelable scheduleDeadline(long delayMs, DeadlineCallback callback) {
                    throw new IllegalStateException("scheduler unavailable");
                }
            },
            dataDir
        );

        try {
            controller.start("bc-7", 1_000L, 1_700_000_000_000L);
            throw new AssertionError("scheduler failure should surface");
        } catch (IllegalStateException expected) {
            assertTrue(expected.getMessage().contains("scheduler unavailable"));
        }
        assertFalse(controller.isActive());
        assertEquals(TrackRecorderController.State.IDLE, controller.getState());
    }

    @Test
    public void reentrantStopWhileStoppingStillReceivesTheCompletedResult() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.append(point(1_000_000_000L)));

        final AtomicReference<TrackRecorderController.StopResult> firstResult = new AtomicReference<>();
        final AtomicReference<TrackRecorderController.StopResult> nestedResult = new AtomicReference<>();
        platform.onUnregister = () -> {
            // Re-enter stop() from inside the first stop's unregister step;
            // this callback must not be dropped while state == STOPPING.
            assertTrue(
                controller.stop(
                    TrackRecorderController.REASON_SERVICE_DESTROYED,
                    nestedResult::set
                )
            );
        };

        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, firstResult::set));
        assertNotNull(firstResult.get());
        assertNotNull(nestedResult.get());
        assertTrue(firstResult.get().stopped);
        assertTrue(nestedResult.get().stopped);
        assertEquals(TrackRecorderController.REASON_USER_STOP, firstResult.get().reason);
        assertEquals(TrackRecorderController.REASON_USER_STOP, nestedResult.get().reason);
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_USER_STOP, record.reason);
    }

    @Test
    public void cleanupFailuresAreReportedButDoNotSkipRemainingStopSteps() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        platform.failUnregister = true;
        platform.failRemoveNotification = true;
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.append(point(1_000_000_000L)));
        final AtomicReference<TrackRecorderController.StopResult> callbackResult = new AtomicReference<>();

        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, callbackResult::set));

        assertNotNull(callbackResult.get());
        assertTrue(callbackResult.get().stopped);
        assertNotNull(callbackResult.get().error);
        assertTrue(callbackResult.get().error.contains("unregister failed"));
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_USER_STOP, record.reason);
        assertEquals(1, record.pointCount);
    }

    @Test
    public void newSessionClearsPreviousStopRecordSoHardKillDoesNotReportStaleReason() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackRecorderController firstController = new TrackRecorderController(
            new RecordingPlatform(),
            new FakeScheduler(),
            dataDir
        );
        assertTrue(firstController.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(firstController.stop(TrackRecorderController.REASON_USER_STOP, null));
        assertNotNull(TrackSegmentWriter.readStopRecord(dataDir));

        // Simulate a new process/session starting while the old stop record is
        // still on disk. It must not inherit the old session's stop reason.
        TrackRecorderController restarted = new TrackRecorderController(
            new RecordingPlatform(),
            new FakeScheduler(),
            dataDir
        );
        assertTrue(restarted.start("bc-8", 2_000L, 1_700_000_001_000L));
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));
        assertTrue(restarted.append(point(2_000_000_000L)));

        // Drop restarted without stop (hard process death). A fresh reader sees
        // IDLE, not the previous session's STOPPED/USER_STOP record.
        TrackRecorderController afterHardKill = new TrackRecorderController(
            new RecordingPlatform(),
            new FakeScheduler(),
            dataDir
        );
        assertEquals(TrackRecorderController.State.IDLE, afterHardKill.snapshot().state);
        assertNull(afterHardKill.snapshot().stopReason);
        assertFalse(afterHardKill.stop(TrackRecorderController.REASON_USER_STOP, null));
        // Let the abandoned writer close before TemporaryFolder cleanup.
        restarted.stop(TrackRecorderController.REASON_SERVICE_DESTROYED, null);
    }

    @Test
    public void fixAtSixHourMonotonicDeadlineAutoStopsWithoutAppendingOrWaitingForHandler() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        long startedNanos = 1_000_000L;
        assertTrue(controller.start("bc-7", startedNanos, 1_700_000_000_000L));
        assertTrue(controller.append(point(startedNanos + 1_000_000_000L)));

        long deadlineNanos = startedNanos + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L;
        assertFalse(controller.append(point(deadlineNanos)));

        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
        assertTrue(scheduler.cancelled);
        assertTrue(scheduler.callback != null);
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, record.reason);
        assertEquals(1, record.pointCount);
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
        List<String> lines = Files.readAllLines(
            new File(dataDir, record.segmentFile).toPath(),
            StandardCharsets.UTF_8
        );
        assertEquals(1, lines.size());
    }

    @Test
    public void deepSleepWithoutLocationFixesAutoStopsWhenElapsedDeadlineWakeupArrives() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        long startedNanos = 5_000_000_000L;
        assertTrue(controller.start("bc-7", startedNanos, 1_700_000_000_000L));

        // No location fix arrives while the device sleeps past the 6h deadline.
        // The wakeup alarm is based on elapsedRealtime, so the delivered
        // timestamp already includes deep sleep and may arrive slightly late.
        long lateWakeupNanos =
            startedNanos
                + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L
                + 45_000_000_000L;
        scheduler.fire(lateWakeupNanos);

        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
        assertFalse(controller.snapshot().recording);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, controller.snapshot().stopReason);
        assertEquals(0, controller.snapshot().pointCount);
        assertTrue(scheduler.cancelled);
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, record.reason);
        assertEquals(0, record.pointCount);
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
    }

    @Test
    public void earlyDeadlineWakeupRearmsRemainingTimeInsteadOfStopping() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        long startedNanos = 2_000_000_000L;
        assertTrue(controller.start("bc-7", startedNanos, 1_700_000_000_000L));
        long fourHoursNanos = 4L * 60L * 60L * 1_000_000_000L;

        scheduler.fire(startedNanos + fourHoursNanos);

        assertEquals(TrackRecorderController.State.RUNNING, controller.getState());
        assertEquals(2, scheduler.scheduleCount);
        assertEquals(
            TrackRecorderController.AUTO_STOP_TIMEOUT_MS - 4L * 60L * 60L * 1000L,
            scheduler.delayMs
        );
        assertFalse(scheduler.cancelled);
        assertTrue(platform.calls.isEmpty());

        scheduler.fire(
            startedNanos + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L
        );
        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, record.reason);
    }

    @Test
    public void cancelledDeadlineWakeupDoesNotAlterManualStop() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );
        assertTrue(controller.start("bc-7", 1_000L, 1_700_000_000_000L));
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        assertTrue(scheduler.cancelled);

        scheduler.fireEvenIfCancelled(
            1_000L + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L
        );

        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_USER_STOP, record.reason);
        assertEquals(
            Arrays.asList("unregisterLocationListener", "removeForegroundNotification", "stopSelf"),
            platform.calls
        );
    }

    @Test
    public void startPublishesOrphanedActiveSegmentBeforeOpeningANewOne() throws Exception {
        File dataDir = temporaryFolder.newFolder("cold-recovery");
        File tracksDir = TrackSegmentWriter.ensureDirectory(
            new File(dataDir, TrackSegmentWriter.TRACKS_DIR_NAME)
        );
        File orphan = new File(tracksDir, "track-bc-7-1000000000-1700000000000.ndjson.active");
        String oldPayload = "{\"bootId\":\"bc-7\",\"elapsedRealtimeNanos\":2000000000,"
            + "\"lat\":39.9,\"lng\":116.4,\"accuracy\":5,\"timestamp\":1700000001000,"
            + "\"provider\":\"gps\"}\n";
        Files.write(orphan.toPath(), oldPayload.getBytes(StandardCharsets.UTF_8));

        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir
        );

        assertTrue(controller.start("bc-7", 5_000_000_000L, 1_700_000_005_000L));

        File oldPublished = new File(tracksDir, "track-bc-7-1000000000-1700000000000.ndjson");
        assertFalse(orphan.exists());
        assertTrue(oldPublished.isFile());
        assertEquals(
            oldPayload,
            new String(Files.readAllBytes(oldPublished.toPath()), StandardCharsets.UTF_8)
        );
        String newActive = controller.snapshot().segmentFile;
        assertNotNull(newActive);
        assertTrue(newActive.endsWith(".ndjson.active"));
        assertNotEquals("tracks/" + orphan.getName(), newActive);

        assertTrue(controller.append(point(5_500_000_000L)));
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        String newPublished = newActive.substring(0, newActive.length() - ".active".length());
        assertTrue(oldPublished.isFile());
        assertTrue(new File(dataDir, newPublished).isFile());
        assertFalse(new File(dataDir, newActive).exists());
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(newPublished, record.segmentFile);
    }

    @Test
    public void rotatesSegmentByIntervalWithoutStoppingOrWritingStopRecord() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir,
            10_000L, // 10s interval
            0
        );

        assertTrue(controller.start("bc-9", 1_000_000_000L, 1_700_000_000_000L));
        String firstSegment = controller.snapshot().segmentFile;
        assertNotNull(firstSegment);
        assertTrue(firstSegment.endsWith(".ndjson.active"));
        assertTrue(controller.append(point(2_000_000_000L)));
        assertTrue(controller.append(point(8_000_000_000L)));
        assertEquals(firstSegment, controller.snapshot().segmentFile);
        assertEquals(2, controller.snapshot().pointCount);

        // Next fix crosses the 10s rotation interval: old segment is flushed,
        // closed & atomically published as .ndjson; new active segment stays
        // .ndjson.active and is invisible to .ndjson enumeration.
        assertTrue(controller.append(point(12_000_000_000L)));
        String secondSegment = controller.snapshot().segmentFile;
        assertNotNull(secondSegment);
        assertNotEquals(firstSegment, secondSegment);
        assertTrue(secondSegment.endsWith(".ndjson.active"));
        String firstPublished = firstSegment.substring(
            0,
            firstSegment.length() - ".active".length()
        );
        assertEquals(TrackRecorderController.State.RUNNING, controller.getState());
        assertEquals(1, controller.snapshot().pointCount);
        assertEquals(1, scheduler.scheduleCount);
        assertFalse(scheduler.cancelled);
        assertTrue(platform.calls.isEmpty());
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));

        File firstFile = new File(dataDir, firstPublished);
        File secondActiveFile = new File(dataDir, secondSegment);
        assertTrue(firstFile.isFile());
        assertFalse(new File(dataDir, firstSegment).exists());
        assertEquals(2, Files.readAllLines(firstFile.toPath(), StandardCharsets.UTF_8).size());
        assertEquals(1, Files.readAllLines(secondActiveFile.toPath(), StandardCharsets.UTF_8).size());

        // Manual stop publishes the second segment as .ndjson and writes
        // last-stop.json with the second segment's own start time (12s, not 1s).
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));
        String secondPublished = secondSegment.substring(
            0,
            secondSegment.length() - ".active".length()
        );
        assertEquals(secondPublished, controller.snapshot().segmentFile);
        assertEquals(1, controller.snapshot().pointCount);
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(secondPublished, record.segmentFile);
        assertEquals(12_000_000_000L, record.startedElapsedRealtimeNanos);
        assertEquals(2, Files.readAllLines(firstFile.toPath(), StandardCharsets.UTF_8).size());
        assertEquals(
            1,
            Files.readAllLines(new File(dataDir, secondPublished).toPath(), StandardCharsets.UTF_8).size()
        );
    }

    @Test
    public void rotatesSegmentByMaxPointsAndNeverRotatesEmptySegment() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir,
            0L,
            2
        );

        assertTrue(controller.start("bc-10", 1_000_000_000L, 1_700_000_000_000L));
        assertFalse(controller.rotateSegment(2_000_000_000L, 1_700_000_001_000L));
        String firstSegment = controller.snapshot().segmentFile;
        assertTrue(firstSegment.endsWith(".ndjson.active"));
        assertTrue(controller.append(point(2_000_000_000L)));
        assertTrue(controller.append(point(3_000_000_000L)));
        assertEquals(firstSegment, controller.snapshot().segmentFile);

        // 3rd point exceeds maxPoints=2, so it lands in a new active segment
        // while the first is published as .ndjson.
        assertTrue(controller.append(point(4_000_000_000L)));
        String secondSegment = controller.snapshot().segmentFile;
        String firstPublished = firstSegment.substring(
            0,
            firstSegment.length() - ".active".length()
        );
        assertNotEquals(firstSegment, secondSegment);
        assertTrue(secondSegment.endsWith(".ndjson.active"));
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));
        assertEquals(
            2,
            Files.readAllLines(new File(dataDir, firstPublished).toPath(), StandardCharsets.UTF_8).size()
        );
        assertEquals(
            1,
            Files.readAllLines(new File(dataDir, secondSegment).toPath(), StandardCharsets.UTF_8).size()
        );
    }

    @Test
    public void sixHourDeadlineStillFiresAfterSegmentRotation() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        FakeScheduler scheduler = new FakeScheduler();
        RecordingPlatform platform = new RecordingPlatform();
        TrackRecorderController controller = new TrackRecorderController(
            platform,
            scheduler,
            dataDir,
            10_000L,
            0
        );
        long startedNanos = 1_000_000_000L;
        assertTrue(controller.start("bc-11", startedNanos, 1_700_000_000_000L));
        assertTrue(controller.append(point(startedNanos + 1_000_000_000L)));
        assertTrue(controller.append(point(startedNanos + 15_000_000_000L)));
        assertEquals(1, scheduler.scheduleCount);

        // 6h deadline is anchored to start time, not the rotated segment time.
        scheduler.fire(startedNanos + TrackRecorderController.AUTO_STOP_TIMEOUT_MS * 1_000_000L);
        assertEquals(TrackRecorderController.State.STOPPED, controller.getState());
        TrackSegmentWriter.StopRecord record = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(record);
        assertEquals(TrackRecorderController.REASON_AUTO_STOP_6H, record.reason);
    }

    @Test
    public void dropsStaleAndOutOfOrderPointsAndResetsOnRotation() throws Exception {
        File dataDir = temporaryFolder.newFolder("ordered");
        TrackRecorderController controller = new TrackRecorderController(
            new RecordingPlatform(), new FakeScheduler(), dataDir, 0L, 2
        );
        assertTrue(controller.start("bc-12", 1_000_000_000L, 1_700_000_000_000L));
        String first = controller.snapshot().segmentFile;
        assertFalse(controller.append(point(999_999_999L)));
        assertTrue(controller.append(point(1_170_000_000L)));
        assertFalse(controller.append(point(1_000_000_000L)));
        assertTrue(controller.append(point(1_300_000_000L)));
        // A stale fix cannot trigger the max-points rotation.
        assertFalse(controller.append(point(1_200_000_000L)));
        assertEquals(first, controller.snapshot().segmentFile);
        assertTrue(controller.append(point(1_400_000_000L)));
        String second = controller.snapshot().segmentFile;
        assertNotEquals(first, second);
        assertFalse(controller.append(point(1_399_999_999L)));
        assertTrue(controller.append(point(1_400_000_000L)));
        assertTrue(controller.append(point(1_500_000_000L)));
        String third = controller.snapshot().segmentFile;
        assertNotEquals(second, third);
        assertTrue(controller.stop(TrackRecorderController.REASON_USER_STOP, null));

        List<String> firstLines = Files.readAllLines(new File(dataDir,
            first.substring(0, first.length() - ".active".length())).toPath(), StandardCharsets.UTF_8);
        List<String> secondLines = Files.readAllLines(new File(dataDir,
            second.substring(0, second.length() - ".active".length())).toPath(), StandardCharsets.UTF_8);
        List<String> thirdLines = Files.readAllLines(new File(dataDir,
            third.substring(0, third.length() - ".active".length())).toPath(), StandardCharsets.UTF_8);
        assertEquals(2, firstLines.size());
        assertTrue(firstLines.get(0).contains("\"elapsedRealtimeNanos\":1170000000"));
        assertTrue(firstLines.get(1).contains("\"elapsedRealtimeNanos\":1300000000"));
        assertEquals(2, secondLines.size());
        assertTrue(secondLines.get(0).contains("\"elapsedRealtimeNanos\":1400000000"));
        assertTrue(secondLines.get(1).contains("\"elapsedRealtimeNanos\":1400000000"));
        assertEquals(1, thirdLines.size());
        assertTrue(thirdLines.get(0).contains("\"elapsedRealtimeNanos\":1500000000"));
    }

}
