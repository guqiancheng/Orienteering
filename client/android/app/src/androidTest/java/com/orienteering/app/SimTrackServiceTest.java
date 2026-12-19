package com.orienteering.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.location.LocationManager;
import android.location.provider.ProviderProperties;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * On-device checks for the SIM-DEVICE native track writer and service gates.
 * Runs on the simDebug variant so the test app is com.orienteering.app.sim and
 * the formal package is never touched.
 */
@RunWith(AndroidJUnit4.class)
public class SimTrackServiceTest {
    private static Context targetContext() {
        return InstrumentationRegistry.getInstrumentation().getTargetContext();
    }

    private static TrackSegmentWriter.TrackPoint point(double lat, double lng, long nanos) {
        return new TrackSegmentWriter.TrackPoint(lat, lng, 5.0, 1_700_000_000_000L + nanos / 1_000_000L, nanos, "gps");
    }

    private static int countLines(String text) {
        int lines = 0;
        for (String line : text.split("\n")) {
            if (!line.trim().isEmpty()) {
                lines++;
            }
        }
        return lines;
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) {
            return;
        }
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        file.delete();
    }

    @Test
    public void segmentWriterPublishesAndPreservesOldSegment() throws Exception {
        Context context = targetContext();
        File dir = new File(context.getFilesDir(), "sim-instrumented-" + System.nanoTime());
        assertTrue(dir.mkdirs() || dir.isDirectory());
        try {
            TrackSegmentWriter first = TrackSegmentWriter.open(dir, "test-boot", 1_000_000L, 1_700_000_000_000L);
            assertTrue(first.append(point(40.0001, 116.3001, 1_000_000L)));
            assertTrue(first.append(point(40.0002, 116.3002, 2_000_000L)));
            first.flush();
            first.close();
            assertTrue(first.publish());
            File firstFile = new File(dir, first.getRelativePath());
            assertTrue(firstFile.isFile());
            byte[] firstBytes = Files.readAllBytes(firstFile.toPath());
            assertEquals(2, countLines(new String(firstBytes, StandardCharsets.UTF_8)));

            TrackSegmentWriter second = TrackSegmentWriter.open(dir, "test-boot", 1_000_001L, 1_700_000_000_001L);
            assertTrue(second.append(point(40.0003, 116.3003, 3_000_000L)));
            second.flush();
            second.close();
            assertTrue(second.publish());
            File secondFile = new File(dir, second.getRelativePath());
            assertNotEquals(firstFile.getName(), secondFile.getName());
            assertArrayEquals("old segment must not be truncated", firstBytes, Files.readAllBytes(firstFile.toPath()));
            assertEquals(1, countLines(new String(Files.readAllBytes(secondFile.toPath()), StandardCharsets.UTF_8)));

            File[] active = new File(dir, TrackSegmentWriter.TRACKS_DIR_NAME)
                .listFiles((d, name) -> name.endsWith(TrackSegmentWriter.ACTIVE_SUFFIX));
            assertTrue(active == null || active.length == 0);
        } finally {
            deleteRecursively(dir);
        }
    }

    @Test
    public void stopRecordRoundTripsOnDeviceStorage() throws Exception {
        Context context = targetContext();
        File dir = new File(context.getFilesDir(), "sim-instrumented-stop-" + System.nanoTime());
        assertTrue(dir.mkdirs() || dir.isDirectory());
        try {
            TrackSegmentWriter.StopRecord record = new TrackSegmentWriter.StopRecord(
                TrackRecorderController.REASON_USER_STOP,
                "test-boot",
                "tracks/track-test.ndjson",
                42,
                1_700_000_123_000L,
                123_000_000L
            );
            TrackSegmentWriter.writeStopRecord(dir, record);
            TrackSegmentWriter.StopRecord restored = TrackSegmentWriter.readStopRecord(dir);
            assertNotNull(restored);
            assertEquals(record.reason, restored.reason);
            assertEquals(record.bootId, restored.bootId);
            assertEquals(record.segmentFile, restored.segmentFile);
            assertEquals(record.pointCount, restored.pointCount);
            assertEquals(record.stoppedAtWallMs, restored.stoppedAtWallMs);
            assertEquals(record.startedElapsedRealtimeNanos, restored.startedElapsedRealtimeNanos);
        } finally {
            deleteRecursively(dir);
        }
    }

    @Test
    public void startGateRejectsInvisibleActivity() {
        Context context = targetContext();
        String rejection = TrackRecorderService.evaluateStartGate(context, false);
        assertEquals(TrackRecorderGate.REASON_ACTIVITY_NOT_VISIBLE, rejection);
    }

    @Test
    public void testProviderRegistrationIsRejectedWithoutMockAppOp() {
        Context context = targetContext();
        LocationManager manager = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        assertNotNull(manager);
        String provider = "simtest_provider";
        boolean rejected = false;
        try {
            ProviderProperties properties = new ProviderProperties.Builder()
                .setAccuracy(ProviderProperties.ACCURACY_FINE)
                .build();
            manager.addTestProvider(provider, properties);
            try {
                manager.removeTestProvider(provider);
            } catch (RuntimeException ignored) {}
        } catch (SecurityException expected) {
            rejected = true;
        } catch (IllegalArgumentException other) {
            fail("Unexpected provider error instead of a mock-location rejection: " + other);
        }
        assertTrue("SIM app must not be allowed to self-inject mock locations", rejected);
    }
}
