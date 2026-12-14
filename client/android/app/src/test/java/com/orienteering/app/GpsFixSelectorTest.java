package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class GpsFixSelectorTest {
    private static final long NOW = 1_700_000_010_000L;

    @Test
    public void rejectsStaleAndInvalidCandidates() {
        List<GpsFixSelector.Fix> candidates = Arrays.asList(
            new GpsFixSelector.Fix(39.9, 116.4, 5.0, NOW - 10_001L, 0L, "gps"),
            new GpsFixSelector.Fix(91.0, 116.4, 4.0, NOW - 500L, NOW - 500L, "gps"),
            new GpsFixSelector.Fix(39.9, -181.0, 4.0, NOW - 500L, NOW - 500L, "gps"),
            new GpsFixSelector.Fix(39.9, 116.4, -2.0, NOW - 500L, NOW - 500L, "gps"),
            new GpsFixSelector.Fix(Double.NaN, 116.4, 4.0, NOW - 500L, NOW - 500L, "gps")
        );
        assertNull(GpsFixSelector.selectBestFix(candidates, NOW, 10_000L));
    }

    @Test
    public void selectsLowestAccuracyWithinWindowAndBreaksTiesByGpsThenRecency() {
        GpsFixSelector.Fix networkCoarse = new GpsFixSelector.Fix(39.90, 116.40, 25.0, NOW - 500L, NOW - 500L, "network");
        GpsFixSelector.Fix networkTie = new GpsFixSelector.Fix(39.91, 116.41, 8.0, NOW - 200L, NOW - 200L, "network");
        GpsFixSelector.Fix gpsOlder = new GpsFixSelector.Fix(39.92, 116.42, 8.0, NOW - 4_000L, NOW - 4_000L, "gps");
        GpsFixSelector.Fix gpsNewer = new GpsFixSelector.Fix(39.93, 116.43, 8.0, NOW - 1_500L, NOW - 1_500L, "gps");

        GpsFixSelector.Fix best = GpsFixSelector.selectBestFix(
            Arrays.asList(networkCoarse, networkTie, gpsOlder, gpsNewer),
            NOW,
            10_000L
        );
        assertNotNull(best);
        assertEquals(39.93, best.lat, 1e-6);
        assertEquals("gps", best.provider);
    }

    @Test
    public void usesFixTimestampForLastKnownWhenReceivedAtIsZero() {
        GpsFixSelector.Fix staleLastKnown = new GpsFixSelector.Fix(39.9, 116.4, 5.0, NOW - 30_000L, 0L, "gps");
        assertNull(GpsFixSelector.selectBestFix(Arrays.asList(staleLastKnown), NOW, 10_000L));

        GpsFixSelector.Fix freshLastKnown = new GpsFixSelector.Fix(39.9, 116.4, 5.0, NOW - 3_000L, 0L, "gps");
        assertNotNull(GpsFixSelector.selectBestFix(Arrays.asList(freshLastKnown), NOW, 10_000L));
    }
}
