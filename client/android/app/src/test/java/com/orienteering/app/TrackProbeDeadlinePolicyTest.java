package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import org.junit.Test;

public class TrackProbeDeadlinePolicyTest {
    @Test
    public void belowAndroid12ExactWakeupNeedsNoSpecialAccess() {
        assertEquals(
            TrackProbeDeadlinePolicy.Mode.EXACT_WAKEUP,
            TrackProbeDeadlinePolicy.resolveMode(30, false)
        );
        assertTrue(TrackProbeDeadlinePolicy.isExactWakeupAvailable(30, false));
    }

    @Test
    public void android12AndNewerWithoutSpecialAccessIsUnavailable() {
        assertEquals(
            TrackProbeDeadlinePolicy.Mode.UNAVAILABLE,
            TrackProbeDeadlinePolicy.resolveMode(31, false)
        );
        assertEquals(
            TrackProbeDeadlinePolicy.Mode.UNAVAILABLE,
            TrackProbeDeadlinePolicy.resolveMode(34, false)
        );
        assertFalse(TrackProbeDeadlinePolicy.isExactWakeupAvailable(31, false));
        assertFalse(TrackProbeDeadlinePolicy.isExactWakeupAvailable(34, false));
    }

    @Test
    public void android12AndNewerWithSpecialAccessUsesExactWakeupOnly() {
        assertEquals(
            TrackProbeDeadlinePolicy.Mode.EXACT_WAKEUP,
            TrackProbeDeadlinePolicy.resolveMode(31, true)
        );
        assertEquals(
            TrackProbeDeadlinePolicy.Mode.EXACT_WAKEUP,
            TrackProbeDeadlinePolicy.resolveMode(34, true)
        );
    }

    @Test
    public void policyExposesNoInexactFallbackMode() {
        assertEquals(
            Arrays.asList(
                TrackProbeDeadlinePolicy.Mode.EXACT_WAKEUP,
                TrackProbeDeadlinePolicy.Mode.UNAVAILABLE
            ),
            Arrays.asList(TrackProbeDeadlinePolicy.Mode.values())
        );
    }
}
