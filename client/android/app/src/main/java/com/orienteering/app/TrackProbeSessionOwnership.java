package com.orienteering.app;

/**
 * Pure-Java ownership state for the track probe service session.
 *
 * Tracks the launch request awaiting a service acknowledgement separately from
 * the session that actually owns the recording. A timed-out or stale request
 * may only cancel its own pending launch; it can never stop or overwrite a
 * session that is already active.
 */
final class TrackProbeSessionOwnership {
    static final long NO_REQUEST = 0L;

    enum StartDecision {
        START,
        ALREADY_RUNNING,
        STALE_IGNORE,
        STALE_STOP_IDLE
    }

    enum TimeoutOutcome {
        NO_PENDING_START,
        KEEP_SESSION,
        CANCEL_IDLE_SERVICE
    }

    interface StartAck {
        void onStartResult(boolean started, String reason, boolean alreadyRunning);
    }

    private long pendingStartRequestId = NO_REQUEST;
    private StartAck pendingStartAck;
    private long sessionOwnerRequestId = NO_REQUEST;

    synchronized boolean registerPendingStart(long requestId, StartAck ack) {
        if (requestId == NO_REQUEST || ack == null) {
            return false;
        }
        pendingStartRequestId = requestId;
        pendingStartAck = ack;
        return true;
    }

    synchronized boolean hasPendingStart(long requestId) {
        return requestId != NO_REQUEST
            && pendingStartRequestId == requestId
            && pendingStartAck != null;
    }

    /**
     * Consumes the acknowledgement for requestId. A stale request can never
     * take another request's acknowledgement.
     */
    synchronized StartAck takePendingAck(long requestId) {
        if (!hasPendingStart(requestId)) {
            return null;
        }
        StartAck ack = pendingStartAck;
        pendingStartRequestId = NO_REQUEST;
        pendingStartAck = null;
        return ack;
    }

    synchronized boolean clearPendingStart(long requestId) {
        if (!hasPendingStart(requestId)) {
            return false;
        }
        pendingStartRequestId = NO_REQUEST;
        pendingStartAck = null;
        return true;
    }

    synchronized StartDecision decideStart(long requestId, boolean sessionActive) {
        boolean pending = hasPendingStart(requestId);
        if (sessionActive) {
            return pending ? StartDecision.ALREADY_RUNNING : StartDecision.STALE_IGNORE;
        }
        return pending ? StartDecision.START : StartDecision.STALE_STOP_IDLE;
    }

    synchronized void markSessionStarted(long requestId) {
        sessionOwnerRequestId = requestId;
    }

    synchronized boolean isSessionOwnedBy(long requestId) {
        return sessionOwnerRequestId != NO_REQUEST && sessionOwnerRequestId == requestId;
    }

    synchronized long getSessionOwnerRequestId() {
        return sessionOwnerRequestId;
    }

    synchronized void clearSession() {
        sessionOwnerRequestId = NO_REQUEST;
    }

    /**
     * Handles the bridge start-ack timeout. The pending ack is always consumed
     * when it belongs to requestId; the idle service may only be stopped when
     * no session is active.
     */
    synchronized TimeoutOutcome onStartAckTimeout(long requestId, boolean sessionActive) {
        if (!clearPendingStart(requestId)) {
            return TimeoutOutcome.NO_PENDING_START;
        }
        return sessionActive
            ? TimeoutOutcome.KEEP_SESSION
            : TimeoutOutcome.CANCEL_IDLE_SERVICE;
    }
}
