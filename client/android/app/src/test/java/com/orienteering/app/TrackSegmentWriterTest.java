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
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class TrackSegmentWriterTest {
    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void appendsNdjsonPointsCarryingBootIdAndElapsedRealtimeNanos() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackSegmentWriter writer = TrackSegmentWriter.open(
            dataDir,
            "bc-7",
            1_000_000L,
            1_700_000_000_000L
        );
        assertTrue(
            writer.append(
                new TrackSegmentWriter.TrackPoint(
                    39.9087,
                    116.3975,
                    5.5,
                    1_700_000_000_123L,
                    123_456_789_000L,
                    "gps"
                )
            )
        );
        assertTrue(
            writer.append(
                new TrackSegmentWriter.TrackPoint(
                    39.9090,
                    116.3980,
                    8.0,
                    1_700_000_001_123L,
                    124_456_789_000L,
                    "gps"
                )
            )
        );
        writer.flush();

        // flush() must make both NDJSON lines visible before close().
        List<String> lines = Files.readAllLines(writer.getFile().toPath(), StandardCharsets.UTF_8);
        assertEquals(2, lines.size());
        assertTrue(lines.get(0).contains("\"bootId\":\"bc-7\""));
        assertTrue(lines.get(0).contains("\"elapsedRealtimeNanos\":123456789000"));
        assertTrue(lines.get(0).contains("\"lat\":39.9087"));
        assertTrue(lines.get(0).contains("\"lng\":116.3975"));
        assertTrue(lines.get(0).contains("\"accuracy\":5.5"));
        assertTrue(lines.get(0).contains("\"provider\":\"gps\""));
        assertTrue(lines.get(1).contains("\"elapsedRealtimeNanos\":124456789000"));
        assertEquals(2, writer.getPointCount());
        assertEquals("tracks/" + writer.getFile().getName(), writer.getRelativePath());
        assertTrue(writer.getRelativePath().endsWith(".ndjson.active"));
        assertTrue(writer.getRelativePath().startsWith("tracks/"));

        writer.close();
        assertTrue(writer.isClosed());
        assertTrue(writer.publish());
        assertTrue(writer.isPublished());
        assertTrue(writer.getRelativePath().endsWith(".ndjson"));
        assertTrue(writer.publish());
    }

    @Test
    public void closedEmptySegmentLeavesNoActiveFile() throws Exception {
        File dataDir = temporaryFolder.newFolder("zero-points");
        TrackSegmentWriter writer = TrackSegmentWriter.open(dataDir, "boot", 123L, 456L);
        assertTrue(writer.getFile().exists());
        writer.flush();
        writer.close();
        assertFalse(writer.publish());
        assertFalse(writer.getFile().exists());
        assertFalse(writer.publish());
    }

    @Test
    public void crossBootIdOpensNewSegmentAndPreservesTheOldOne() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackSegmentWriter first = TrackSegmentWriter.open(dataDir, "bc-7", 111L, 1_000L);
        first.append(new TrackSegmentWriter.TrackPoint(39.9, 116.4, 5.0, 1_001L, 500L, "gps"));
        first.close();
        String firstContent = new String(
            Files.readAllBytes(first.getFile().toPath()),
            StandardCharsets.UTF_8
        );

        TrackSegmentWriter second = TrackSegmentWriter.open(dataDir, "bc-8", 222L, 2_000L);
        second.append(new TrackSegmentWriter.TrackPoint(40.0, 116.5, 6.0, 2_001L, 600L, "gps"));
        second.close();

        assertNotEquals(first.getRelativePath(), second.getRelativePath());
        assertTrue(first.getFile().isFile());
        assertTrue(second.getFile().isFile());
        assertEquals(
            firstContent,
            new String(Files.readAllBytes(first.getFile().toPath()), StandardCharsets.UTF_8)
        );
        assertTrue(
            new String(Files.readAllBytes(second.getFile().toPath()), StandardCharsets.UTF_8)
                .contains("\"bootId\":\"bc-8\"")
        );
        assertTrue(firstContent.contains("\"bootId\":\"bc-7\""));
        assertEquals(2, new File(dataDir, "tracks").listFiles().length);
    }

    @Test
    public void orphanedActiveSegmentsArePublishedPreservingBytesAndEmptyResidueRemoved() throws Exception {
        File dataDir = temporaryFolder.newFolder("recover");
        File tracksDir = new File(dataDir, TrackSegmentWriter.TRACKS_DIR_NAME);
        assertTrue(tracksDir.mkdirs());
        File orphan = new File(tracksDir, "track-bc-7-111-1000.ndjson.active");
        String payload = "{\"bootId\":\"bc-7\",\"elapsedRealtimeNanos\":10,"
            + "\"lat\":39.9,\"lng\":116.4,\"accuracy\":5,\"timestamp\":1000}\n";
        Files.write(orphan.toPath(), payload.getBytes(StandardCharsets.UTF_8));
        File empty = new File(tracksDir, "track-bc-7-222-2000.ndjson.active");
        assertTrue(empty.createNewFile());
        File alreadyPublished = new File(tracksDir, "track-bc-7-333-3000.ndjson");
        Files.write(alreadyPublished.toPath(), "keep".getBytes(StandardCharsets.UTF_8));
        File orphanWithTarget = new File(tracksDir, "track-bc-7-333-3000.ndjson.active");
        Files.write(orphanWithTarget.toPath(), "new".getBytes(StandardCharsets.UTF_8));

        assertEquals(2, TrackSegmentWriter.recoverOrphanedActiveSegments(dataDir));

        File published = new File(tracksDir, "track-bc-7-111-1000.ndjson");
        assertFalse(orphan.exists());
        assertTrue(published.isFile());
        assertEquals(
            payload,
            new String(Files.readAllBytes(published.toPath()), StandardCharsets.UTF_8)
        );
        assertFalse(empty.exists());
        assertEquals(
            "keep",
            new String(Files.readAllBytes(alreadyPublished.toPath()), StandardCharsets.UTF_8)
        );
        assertTrue(orphanWithTarget.isFile());
        assertEquals(0, TrackSegmentWriter.recoverOrphanedActiveSegments(dataDir));
    }

    @Test
    public void processRestartAlwaysAllocatesFreshSegmentEvenForSameBootAndTiming() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackSegmentWriter first = TrackSegmentWriter.open(dataDir, "bc-7", 111L, 1_000L);
        first.append(new TrackSegmentWriter.TrackPoint(39.9, 116.4, 5.0, 1_001L, 500L, "gps"));
        first.close();
        String firstContent = new String(
            Files.readAllBytes(first.getFile().toPath()),
            StandardCharsets.UTF_8
        );

        TrackSegmentWriter restarted = TrackSegmentWriter.open(dataDir, "bc-7", 111L, 1_000L);
        restarted.append(
            new TrackSegmentWriter.TrackPoint(40.0, 116.5, 6.0, 2_001L, 600L, "gps")
        );
        restarted.close();

        assertNotEquals(first.getRelativePath(), restarted.getRelativePath());
        assertEquals(
            firstContent,
            new String(Files.readAllBytes(first.getFile().toPath()), StandardCharsets.UTF_8)
        );
        String restartedContent = new String(
            Files.readAllBytes(restarted.getFile().toPath()),
            StandardCharsets.UTF_8
        );
        assertEquals(1, restartedContent.split("\n").length);
        assertTrue(restartedContent.contains("\"elapsedRealtimeNanos\":600"));
        assertEquals(2, new File(dataDir, "tracks").listFiles().length);
    }

    @Test
    public void stopReasonPersistsAcrossReloadAndCorruptOrMissingRecordIsIgnored() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));

        TrackSegmentWriter.StopRecord record = new TrackSegmentWriter.StopRecord(
            TrackRecorderController.REASON_AUTO_STOP_6H,
            "bc-7",
            "tracks/track-bc-7-111-1000.ndjson",
            3,
            1_700_000_005_000L,
            1_700_000_000_000L
        );
        File target = TrackSegmentWriter.writeStopRecord(dataDir, record);
        assertEquals("tracks/last-stop.json", TrackSegmentWriter.STOP_RECORD_RELATIVE_PATH);
        assertEquals(
            new File(new File(dataDir, "tracks"), "last-stop.json").getCanonicalFile(),
            target.getCanonicalFile()
        );
        String raw = new String(Files.readAllBytes(target.toPath()), StandardCharsets.UTF_8);
        assertTrue(raw.contains("\"reason\":\"AUTO_STOP_6H\""));
        assertTrue(raw.contains("\"bootId\":\"bc-7\""));

        TrackSegmentWriter.StopRecord parsed = TrackSegmentWriter.readStopRecord(dataDir);
        assertNotNull(parsed);
        assertEquals("AUTO_STOP_6H", parsed.reason);
        assertEquals("bc-7", parsed.bootId);
        assertEquals("tracks/track-bc-7-111-1000.ndjson", parsed.segmentFile);
        assertEquals(3, parsed.pointCount);
        assertEquals(1_700_000_005_000L, parsed.stoppedAtWallMs);
        assertEquals(1_700_000_000_000L, parsed.startedElapsedRealtimeNanos);

        Files.write(target.toPath(), "not-json".getBytes(StandardCharsets.UTF_8));
        assertNull(TrackSegmentWriter.readStopRecord(dataDir));
    }

    @Test
    public void invalidPointsAreRejectedAndClosedWriterRejectsFurtherAppends() throws Exception {
        File dataDir = temporaryFolder.newFolder("data");
        TrackSegmentWriter writer = TrackSegmentWriter.open(dataDir, "bc-7", 111L, 1_000L);
        assertFalse(
            writer.append(
                new TrackSegmentWriter.TrackPoint(Double.NaN, 116.4, 5.0, 1_001L, 500L, "gps")
            )
        );
        assertFalse(
            writer.append(
                new TrackSegmentWriter.TrackPoint(39.9, 181.0, 5.0, 1_001L, 500L, "gps")
            )
        );
        assertFalse(
            writer.append(
                new TrackSegmentWriter.TrackPoint(39.9, 116.4, -1.0, 1_001L, 500L, "gps")
            )
        );
        assertEquals(0, writer.getPointCount());
        writer.close();
        try {
            writer.append(new TrackSegmentWriter.TrackPoint(39.9, 116.4, 5.0, 1_001L, 500L, "gps"));
            throw new AssertionError("append after close should fail");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("closed"));
        }
    }
}
