package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;

import org.junit.Test;

public class BootIdentityTest {
    private static final long WALL_MS = 1_765_432_100_000L;
    private static final long ELAPSED_MS = 65_000L;

    @Test
    public void prefersBootCountWhenItCanDistinguishReboots() {
        assertEquals("bc-7", BootIdentity.composeBootId("7", 1_765_000_000L, WALL_MS, ELAPSED_MS));
    }

    @Test
    public void fallsBackToProcBtimeWhenBootCountIsMissingOrZero() {
        assertEquals("bt-1765000000", BootIdentity.composeBootId(null, 1_765_000_000L, WALL_MS, ELAPSED_MS));
        assertEquals("bt-1765000000", BootIdentity.composeBootId("0", 1_765_000_000L, WALL_MS, ELAPSED_MS));
        assertEquals("bt-1765000000", BootIdentity.composeBootId("not-a-number", 1_765_000_000L, WALL_MS, ELAPSED_MS));
    }

    @Test
    public void derivesACoarseStableBucketWithoutBootMetadata() {
        String id = BootIdentity.composeBootId(null, null, WALL_MS, ELAPSED_MS);
        assertEquals("rt-2942386", id);
        // Same boot epoch and elapsed reading: identical identity (process restart).
        assertEquals(id, BootIdentity.composeBootId(null, null, WALL_MS + 60_000L, ELAPSED_MS + 60_000L));
        // A different boot epoch after reboot: identity changes.
        assertNotEquals(id, BootIdentity.composeBootId(null, null, WALL_MS + 3_600_000L, 5_000L));
    }

    @Test
    public void coarseBucketQuantizesToTenMinutesAndClampsNegativeEpoch() {
        // Known trade-off: shifts staying inside the same 10-minute bucket share an id;
        // shifts crossing the 600,000 ms boundary produce a new id.
        long bucketStartWallMs = 2_942_386L * 600_000L + ELAPSED_MS;
        String base = BootIdentity.composeBootId(null, null, bucketStartWallMs, ELAPSED_MS);
        assertEquals("rt-2942386", base);
        assertEquals(base, BootIdentity.composeBootId(null, null, bucketStartWallMs + 599_999L, ELAPSED_MS));
        assertEquals("rt-2942387", BootIdentity.composeBootId(null, null, bucketStartWallMs + 600_000L, ELAPSED_MS));
        assertEquals("rt-0", BootIdentity.composeBootId(null, null, 1_000L, 5_000L));
    }
}
