package com.orienteering.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CompassMathTest {
    private static final double EPS = 1e-6;

    @Test
    public void normalizeDegKeepsHeadingsInZeroTo360() {
        assertEquals(0.0, CompassMath.normalizeDeg(0.0), EPS);
        assertEquals(359.5, CompassMath.normalizeDeg(359.5), EPS);
        assertEquals(0.0, CompassMath.normalizeDeg(360.0), EPS);
        assertEquals(1.0, CompassMath.normalizeDeg(361.0), EPS);
        assertEquals(359.0, CompassMath.normalizeDeg(-1.0), EPS);
        assertEquals(270.0, CompassMath.normalizeDeg(-450.0), EPS);
        assertTrue(Double.isNaN(CompassMath.normalizeDeg(Double.NaN)));
        assertTrue(Double.isNaN(CompassMath.normalizeDeg(Double.POSITIVE_INFINITY)));
    }

    @Test
    public void shortestDiffTakesTheShortWayAcrossZero() {
        assertEquals(4.0, CompassMath.shortestDiff(358.0, 2.0), EPS);
        assertEquals(-4.0, CompassMath.shortestDiff(2.0, 358.0), EPS);
        assertEquals(180.0, CompassMath.shortestDiff(0.0, 180.0), EPS);
        assertEquals(-179.0, CompassMath.shortestDiff(181.0, 2.0), EPS);
        assertEquals(0.0, CompassMath.shortestDiff(123.0, 123.0), EPS);
    }

    @Test
    public void headingFromAzimuthConvertsRadiansAndNormalizes() {
        assertEquals(0.0, CompassMath.headingFromAzimuth(0.0), EPS);
        assertEquals(90.0, CompassMath.headingFromAzimuth(Math.PI / 2.0), EPS);
        assertEquals(270.0, CompassMath.headingFromAzimuth(-Math.PI / 2.0), EPS);
        assertTrue(Double.isNaN(CompassMath.headingFromAzimuth(Double.NaN)));
    }

    @Test
    public void applyDeclinationShiftsMagneticHeadingToTrueNorth() {
        // East declination is positive: magnetic 10 with +5 declination is true 15.
        assertEquals(15.0, CompassMath.applyDeclination(10.0, 5.0), EPS);
        // West declination is negative and wraps across zero.
        assertEquals(355.0, CompassMath.applyDeclination(0.0, -5.0), EPS);
        assertEquals(2.0, CompassMath.applyDeclination(357.0, 5.0), EPS);
        assertTrue(Double.isNaN(CompassMath.applyDeclination(Double.NaN, 5.0)));
    }

    @Test
    public void remapAxesCoverAllFourScreenRotations() {
        // Independent Android Surface and SensorManager encodings.
        assertArrayEquals(new int[] {1, 2}, CompassMath.remapAxesForRotation(0));
        assertArrayEquals(new int[] {2, 129}, CompassMath.remapAxesForRotation(1));
        assertArrayEquals(new int[] {129, 130}, CompassMath.remapAxesForRotation(2));
        assertArrayEquals(new int[] {130, 1}, CompassMath.remapAxesForRotation(3));
        assertArrayEquals(new int[] {1, 2}, CompassMath.remapAxesForRotation(42));
    }

    @Test
    public void queuedSamplesCannotRefreshEitherStream() {
        assertFalse(CompassMath.acceptSample(5000, 3499, 0, 1500));
        assertFalse(CompassMath.acceptSample(5000, 4500, 4600, 1500));
        assertFalse(CompassMath.acceptSample(5000, 4600, 4600, 1500));
        assertFalse(CompassMath.acceptSample(5000, 5001, 0, 1500));
        assertTrue(CompassMath.acceptSample(5000, 3500, 0, 1500));
        assertFalse(CompassMath.isDualStreamFresh(5001, 3500, 5000, 1500));
        assertTrue(CompassMath.isDualStreamFresh(5001, 5001, 5000, 1500));
    }

    @Test
    public void tiltCoversFlatUprightAndFaceDownPoses() {
        // Identity matrix: screen normal points up, phone lies flat.
        float[] flat = new float[] { 1f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 1f };
        assertEquals(0.0, CompassMath.tiltDegFromRotationMatrix(flat), 1e-3);

        // Screen normal horizontal: phone held upright.
        float[] upright = new float[] { 1f, 0f, 0f, 0f, 0f, -1f, 0f, 1f, 0f };
        assertEquals(90.0, CompassMath.tiltDegFromRotationMatrix(upright), 1e-3);

        // Face down: screen normal points into the ground, must not be read as "flat".
        float[] faceDown = new float[] { 1f, 0f, 0f, 0f, -1f, 0f, 0f, 0f, -1f };
        assertEquals(180.0, CompassMath.tiltDegFromRotationMatrix(faceDown), 1e-3);

        // Out-of-range and malformed input never throws.
        float[] noisy = new float[] { 0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, 1.7f };
        assertEquals(0.0, CompassMath.tiltDegFromRotationMatrix(noisy), 1e-3);
        assertTrue(Double.isNaN(CompassMath.tiltDegFromRotationMatrix(null)));
        assertTrue(Double.isNaN(CompassMath.tiltDegFromRotationMatrix(new float[8])));
    }

    @Test
    public void tiltGuardUsesHysteresisBetween60And50() {
        assertFalse(CompassMath.nextTiltTooSteep(false, 60.0));
        assertTrue(CompassMath.nextTiltTooSteep(false, 60.5));
        // Between 50 and 60 the previous state is kept, so the guard cannot flicker.
        assertFalse(CompassMath.nextTiltTooSteep(false, 55.0));
        assertTrue(CompassMath.nextTiltTooSteep(true, 55.0));
        assertTrue(CompassMath.nextTiltTooSteep(true, 50.5));
        assertFalse(CompassMath.nextTiltTooSteep(true, 50.0));
        assertFalse(CompassMath.nextTiltTooSteep(true, 0.0));
        // Unknown tilt fails closed.
        assertTrue(CompassMath.nextTiltTooSteep(false, Double.NaN));
    }

    @Test
    public void tiltGuardExitFiresOnlyOnTheRecoveryFrame() {
        // Leaving the guard happens exactly once, on the frame whose tilt is back inside 50.
        assertTrue(CompassMath.exitsTiltGuard(true, 49.9));
        assertTrue(CompassMath.exitsTiltGuard(true, 50.0));
        // Still between the two thresholds keeps the guard set: no rebuild yet.
        assertFalse(CompassMath.exitsTiltGuard(true, 50.5));
        assertFalse(CompassMath.exitsTiltGuard(true, 60.0));
        // Never too steep: there is nothing to exit, so no rebuild.
        assertFalse(CompassMath.exitsTiltGuard(false, 0.0));
        assertFalse(CompassMath.exitsTiltGuard(false, 49.9));
        // Unknown tilt fails closed and never counts as an exit.
        assertFalse(CompassMath.exitsTiltGuard(true, Double.NaN));
    }

    @Test
    public void tiltExitFrameRebuildsTheSmootherBeforeShowingTheHeading() {
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.35);
        // North while the phone is upright.
        assertEquals(0.0, smoother.update(0.0), EPS);

        // The phone is tipped over: the guard is set and the tilted headings pollute the
        // filter. An opposite sample is a fixed point of the unit-circle average, so without
        // a rebuild the history would never rotate back.
        boolean tooSteep = CompassMath.nextTiltTooSteep(false, 75.0);
        assertTrue(tooSteep);
        for (int i = 0; i < 4; i++) {
            smoother.update(180.0);
        }

        // Back upright and facing east: the exit frame must rebuild first, not average.
        double recoveredTilt = 40.0;
        assertTrue(CompassMath.exitsTiltGuard(tooSteep, recoveredTilt));
        smoother.reset();
        tooSteep = CompassMath.nextTiltTooSteep(tooSteep, recoveredTilt);
        assertFalse(tooSteep);
        assertEquals(90.0, smoother.update(90.0), EPS);
    }

    @Test
    public void onlyMediumAndHighAccuracyAreReliable() {
        assertFalse(CompassMath.isReliableAccuracy(CompassMath.ACCURACY_UNRELIABLE));
        assertFalse(CompassMath.isReliableAccuracy(CompassMath.ACCURACY_LOW));
        assertTrue(CompassMath.isReliableAccuracy(CompassMath.ACCURACY_MEDIUM));
        assertTrue(CompassMath.isReliableAccuracy(CompassMath.ACCURACY_HIGH));

        assertEquals("high", CompassMath.accuracyLabel(CompassMath.ACCURACY_HIGH));
        assertEquals("medium", CompassMath.accuracyLabel(CompassMath.ACCURACY_MEDIUM));
        assertEquals("low", CompassMath.accuracyLabel(CompassMath.ACCURACY_LOW));
        assertEquals("unreliable", CompassMath.accuracyLabel(CompassMath.ACCURACY_UNRELIABLE));
    }

    @Test
    public void staleDetectionNeverTrustsAMissingOrOldSample() {
        long now = 1_700_000_010_000L;
        assertTrue(CompassMath.isStale(now, 0L, 1_500L));
        assertTrue(CompassMath.isStale(now, now - 1_501L, 1_500L));
        assertFalse(CompassMath.isStale(now, now - 1_500L, 1_500L));
        assertFalse(CompassMath.isStale(now, now, 1_500L));
    }

    @Test
    public void onlyTheCurrentForegroundGenerationMayRunQueuedWork() {
        // A start / watchdog / screen flag queued before a pause is discarded in the background.
        assertFalse(CompassMath.isCurrentSession(4, 4, false));
        // Work from an older generation (before a stop, a pause or a rate switch) is discarded.
        assertFalse(CompassMath.isCurrentSession(3, 4, true));
        assertTrue(CompassMath.isCurrentSession(4, 4, true));
    }

    @Test
    public void degradedHeadingNeedsBothSensorStreamsFresh() {
        long now = 1_700_000_010_000L;
        long timeout = 1_500L;
        assertTrue(CompassMath.isDualStreamFresh(now, now - 100L, now - 1_400L, timeout));

        // Magnetometer stopped: gravity alone keeps arriving, the heading must not go live.
        assertFalse(CompassMath.isDualStreamFresh(now, now, now - 1_501L, timeout));
        // Gravity stopped: the mirror case.
        assertFalse(CompassMath.isDualStreamFresh(now, now - 1_501L, now, timeout));
        // A stream that has never delivered a sample is not fresh.
        assertFalse(CompassMath.isDualStreamFresh(now, now, 0L, timeout));

        // Both streams back inside the window re-enable the heading.
        assertTrue(CompassMath.isDualStreamFresh(now + 2_000L, now + 2_000L, now + 1_900L, timeout));
    }

    @Test
    public void declinationDropsOutOnceThePositionExpires() {
        long expiresAt = 1_700_000_070_000L;
        assertEquals(
            -5.0,
            CompassMath.usableDeclination(-5.0, expiresAt, expiresAt - 1L),
            EPS
        );
        // Same coordinate carried across sessions: after the position window it is unusable.
        assertNull(CompassMath.usableDeclination(-5.0, expiresAt, expiresAt));
        assertNull(CompassMath.usableDeclination(-5.0, null, expiresAt - 1L));
        assertNull(CompassMath.usableDeclination(null, expiresAt, expiresAt - 1L));
        assertNull(CompassMath.usableDeclination(Double.NaN, expiresAt, expiresAt - 1L));
    }

    @Test
    public void smootherAveragesInUnitCircleSpaceAcrossTheZeroSeam() {
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.5);

        // First sample passes through untouched.
        assertEquals(358.0, smoother.update(358.0), 1e-6);

        // 358 -> 2 must move 4 degrees forward, not 356 degrees backward.
        double acrossSeam = smoother.update(2.0);
        assertEquals(0.0, acrossSeam, 1e-6);

        // Continuing in the same direction keeps moving forward.
        double forward = smoother.update(4.0);
        assertEquals(2.0, forward, 1e-6);

        // A reset (display rotation change) drops the history.
        smoother.reset();
        assertEquals(200.0, smoother.update(200.0), 1e-6);
    }

    @Test
    public void smootherRestartsFromTheRecoveredHeadingAfterAStaleGap() {
        final long timeout = 1_500L;
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.35);

        // North, with a target locked at 0 degrees.
        assertEquals(0.0, smoother.update(0.0), EPS);

        // The stream went quiet: the watchdog may not have run yet, but the gap already
        // exceeds the stale window when the next frame arrives, so the plugin re-initializes.
        long lastSample = 12_000L;
        long recoveredAt = 15_000L;
        assertTrue(CompassMath.isStale(recoveredAt, lastSample, timeout));
        if (CompassMath.isStale(recoveredAt, lastSample, timeout)) {
            smoother.reset();
        }
        // Recovering to the east must show east on the first frame, not a blend with north.
        assertEquals(90.0, smoother.update(90.0), EPS);

        // A second outage recovers to the south; the first frame is exact again.
        long lastSample2 = 18_000L;
        long recoveredAt2 = 20_000L;
        assertTrue(CompassMath.isStale(recoveredAt2, lastSample2, timeout));
        smoother.reset();
        assertEquals(180.0, smoother.update(180.0), EPS);

        // Continuous sampling stays inside the window, so the history is kept and the zero
        // seam is still crossed smoothly instead of snapping.
        CompassMath.HeadingSmoother continuous = new CompassMath.HeadingSmoother(0.5);
        continuous.update(358.0);
        assertFalse(CompassMath.isStale(15_000L, 14_000L, timeout));
        assertEquals(0.0, continuous.update(2.0), 1e-6);
    }

    @Test
    public void fallbackPairRecoveryCountsAsAGapForTheSmoother() {
        final long timeout = 1_500L;
        // Magnetometer stopped while gravity kept arriving: the pair is not fresh.
        assertFalse(CompassMath.isDualStreamFresh(15_000L, 14_900L, 13_000L, timeout));
        // Even after the magnetometer resumes, the last valid pair is far outside the window,
        // so the first recovered frame must rebuild the smoother.
        assertTrue(CompassMath.isStale(15_000L, 13_000L, timeout));
        assertTrue(CompassMath.isDualStreamFresh(15_000L, 14_900L, 15_000L, timeout));
    }

    @Test
    public void reliableAccuracyRecoveryOnlyCountsOnTheCrossingFrame() {
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_UNRELIABLE, CompassMath.ACCURACY_UNRELIABLE));
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_LOW, CompassMath.ACCURACY_LOW));
        assertTrue(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_UNRELIABLE, CompassMath.ACCURACY_MEDIUM));
        assertTrue(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_LOW, CompassMath.ACCURACY_HIGH));
        // Inside the reliable set the smoothing history must be kept.
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_MEDIUM, CompassMath.ACCURACY_HIGH));
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_HIGH, CompassMath.ACCURACY_MEDIUM));
        // Falling out of the reliable set never rebuilds on its own; the recovery frame does.
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_HIGH, CompassMath.ACCURACY_UNRELIABLE));
        assertFalse(CompassMath.entersReliableAccuracy(CompassMath.ACCURACY_MEDIUM, CompassMath.ACCURACY_LOW));
    }

    @Test
    public void accuracyRecoveryRebuildsTheSmootherOnItsFirstFrame() {
        final long timeout = 1_500L;
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.35);

        // Registration starts fail-closed: north samples fill the history while accuracy is 0.
        long lastSample = 19_500L;
        for (int i = 0; i < 6; i++) {
            lastSample += 80L;
            assertEquals(0.0, smoother.update(0.0), EPS);
        }

        // Accuracy recovers while the runner faces east; sampling never stopped (80 ms << 1500 ms),
        // so only the accuracy crossing can trigger the rebuild.
        long recoveredAt = lastSample + 80L;
        assertFalse(CompassMath.isStale(recoveredAt, lastSample, timeout));
        assertTrue(CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_UNRELIABLE,
            CompassMath.ACCURACY_MEDIUM
        ));
        smoother.reset();
        // Without the rebuild this frame reads about 28.3 degrees, i.e. 61.7 degrees off east.
        assertEquals(90.0, smoother.update(90.0), EPS);
    }

    @Test
    public void dueSouthRecoveryDoesNotStayStuckOnNorth() {
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.35);
        assertEquals(0.0, smoother.update(0.0), EPS);
        // Opposite samples are a fixed point of the unit-circle average: the old north tail
        // never rotates towards south, so this history can never be averaged back into shape.
        assertEquals(0.0, smoother.update(180.0), EPS);
        assertEquals(0.0, smoother.update(180.0), EPS);

        // The recovery frame rebuilds first, so the true south direction is shown at once.
        smoother.reset();
        assertEquals(180.0, smoother.update(180.0), EPS);
    }

    @Test
    public void reliableAccuracyTransitionsKeepTheZeroSeamSmoothing() {
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.5);
        assertEquals(358.0, smoother.update(358.0), EPS);

        // medium -> high stays inside the reliable set: no rebuild, the seam crossing stays smooth.
        assertFalse(CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_MEDIUM,
            CompassMath.ACCURACY_HIGH
        ));
        assertEquals(0.0, smoother.update(2.0), 1e-6);

        // high -> medium is not a recovery either.
        assertFalse(CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_HIGH,
            CompassMath.ACCURACY_MEDIUM
        ));
        assertEquals(2.0, smoother.update(4.0), 1e-6);
    }

    @Test
    public void degradedPairRecoveryIsDrivenByTheMagnetometerAccuracy() {
        final long now = 30_000L;
        final long timeout = 1_500L;
        // Gravity keeps arriving, so the pair stays fresh and the time-gap rebuild never fires.
        assertTrue(CompassMath.isDualStreamFresh(now, now - 100L, now - 100L, timeout));
        assertFalse(CompassMath.isStale(now, now - 100L, timeout));
        // The magnetometer crossing is the only signal that can rebuild the filter.
        assertTrue(CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_UNRELIABLE,
            CompassMath.ACCURACY_MEDIUM
        ));
        // Accelerometer frames reuse the last accuracy, so they can neither fake nor repeat one.
        assertFalse(CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_MEDIUM,
            CompassMath.ACCURACY_MEDIUM
        ));
    }

    @Test
    public void staleGapAndAccuracyRecoveryRebuildOnceAndKeepTheFirstFrameExact() {
        final long timeout = 1_500L;
        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.35);
        assertEquals(0.0, smoother.update(0.0), EPS);

        long lastSample = 10_000L;
        long recoveredAt = 12_000L;
        boolean staleGap = CompassMath.isStale(recoveredAt, lastSample, timeout);
        boolean accuracyRecovered = CompassMath.entersReliableAccuracy(
            CompassMath.ACCURACY_UNRELIABLE,
            CompassMath.ACCURACY_HIGH
        );
        assertTrue(staleGap);
        assertTrue(accuracyRecovered);

        // Both conditions may fire on the same frame; a second reset is idempotent.
        if (staleGap || accuracyRecovered) {
            smoother.reset();
        }
        if (accuracyRecovered) {
            smoother.reset();
        }
        assertEquals(270.0, smoother.update(270.0), EPS);
    }

    @Test
    public void smootherRejectsInvalidAlphaAndNaNInput() {
        try {
            new CompassMath.HeadingSmoother(0.0);
            org.junit.Assert.fail("alpha 0 must be rejected");
        } catch (IllegalArgumentException expected) {
            // expected
        }
        try {
            new CompassMath.HeadingSmoother(1.5);
            org.junit.Assert.fail("alpha > 1 must be rejected");
        } catch (IllegalArgumentException expected) {
            // expected
        }

        CompassMath.HeadingSmoother smoother = new CompassMath.HeadingSmoother(0.3);
        assertTrue(Double.isNaN(smoother.update(Double.NaN)));
        assertFalse(smoother.isInitialized());
    }
}
