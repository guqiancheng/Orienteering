package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class TrackProbeSessionOwnershipTest {
    private static TrackProbeSessionOwnership.StartAck recordingAck(List<String> results) {
        return (started, reason, alreadyRunning) ->
            results.add(started + ":" + reason + ":" + alreadyRunning);
    }

    @Test
    public void duplicateStartWhileSessionActiveDecidesAlreadyRunningAndKeepsOwner() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        assertTrue(ownership.registerPendingStart(1L, recordingAck(new ArrayList<>())));
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.START,
            ownership.decideStart(1L, false)
        );
        ownership.markSessionStarted(1L);

        assertTrue(ownership.registerPendingStart(2L, recordingAck(new ArrayList<>())));
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.ALREADY_RUNNING,
            ownership.decideStart(2L, true)
        );
        assertEquals(1L, ownership.getSessionOwnerRequestId());
        assertTrue(ownership.isSessionOwnedBy(1L));
        assertFalse(ownership.isSessionOwnedBy(2L));
    }

    @Test
    public void timeoutForDuplicateStartWhileSessionActiveKeepsExistingSession() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        ownership.registerPendingStart(1L, recordingAck(new ArrayList<>()));
        ownership.decideStart(1L, false);
        ownership.takePendingAck(1L);
        ownership.markSessionStarted(1L);

        List<String> duplicateResults = new ArrayList<>();
        ownership.registerPendingStart(2L, recordingAck(duplicateResults));

        assertEquals(
            TrackProbeSessionOwnership.TimeoutOutcome.KEEP_SESSION,
            ownership.onStartAckTimeout(2L, true)
        );
        assertTrue(ownership.isSessionOwnedBy(1L));
        assertFalse(ownership.hasPendingStart(2L));
        assertNull(ownership.takePendingAck(2L));
        assertFalse(ownership.isSessionOwnedBy(2L));

        // The delayed start command for the expired request must be ignored
        // instead of stopping or restarting the active session.
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.STALE_IGNORE,
            ownership.decideStart(2L, true)
        );
    }

    @Test
    public void timeoutForIdlePendingStartOnlyCancelsThatLaunch() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        ownership.registerPendingStart(3L, recordingAck(new ArrayList<>()));

        assertEquals(
            TrackProbeSessionOwnership.TimeoutOutcome.CANCEL_IDLE_SERVICE,
            ownership.onStartAckTimeout(3L, false)
        );
        assertFalse(ownership.hasPendingStart(3L));
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.STALE_STOP_IDLE,
            ownership.decideStart(3L, false)
        );
    }

    @Test
    public void staleTimeoutCannotCancelAnotherRequestsPendingStart() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        ownership.registerPendingStart(1L, recordingAck(new ArrayList<>()));
        ownership.registerPendingStart(2L, recordingAck(new ArrayList<>()));

        assertEquals(
            TrackProbeSessionOwnership.TimeoutOutcome.NO_PENDING_START,
            ownership.onStartAckTimeout(1L, false)
        );
        assertTrue(ownership.hasPendingStart(2L));
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.START,
            ownership.decideStart(2L, false)
        );
    }

    @Test
    public void timeoutAfterAckConsumedDoesNothing() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        List<String> results = new ArrayList<>();
        ownership.registerPendingStart(4L, recordingAck(results));

        assertNotNull(ownership.takePendingAck(4L));
        assertEquals(
            TrackProbeSessionOwnership.TimeoutOutcome.NO_PENDING_START,
            ownership.onStartAckTimeout(4L, false)
        );
        assertNull(ownership.takePendingAck(4L));
        assertEquals(Arrays.asList(), results);
    }

    @Test
    public void sessionOwnerIsRecordedAndClearedOnStop() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        ownership.registerPendingStart(5L, recordingAck(new ArrayList<>()));
        assertNotNull(ownership.takePendingAck(5L));
        ownership.markSessionStarted(5L);
        assertEquals(5L, ownership.getSessionOwnerRequestId());

        ownership.clearSession();
        assertEquals(TrackProbeSessionOwnership.NO_REQUEST, ownership.getSessionOwnerRequestId());
        assertFalse(ownership.isSessionOwnedBy(5L));
        assertEquals(
            TrackProbeSessionOwnership.StartDecision.STALE_STOP_IDLE,
            ownership.decideStart(5L, false)
        );
    }

    @Test
    public void registerRejectsZeroRequestOrNullAck() {
        TrackProbeSessionOwnership ownership = new TrackProbeSessionOwnership();
        assertFalse(ownership.registerPendingStart(0L, recordingAck(new ArrayList<>())));
        assertFalse(ownership.registerPendingStart(1L, null));
        assertFalse(ownership.hasPendingStart(1L));
    }
}
