package com.orienteering.app;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Pure Java NDJSON segment writer and stop-reason persistence.
 *
 * Each writer owns a brand-new file under {@code <Directory.Data>/tracks/}.
 * Creation uses {@link File#createNewFile()} so a process restart can never
 * truncate or overwrite an older segment, even when bootId and timing values
 * happen to repeat.
 */
final class TrackSegmentWriter {
    static final String TRACKS_DIR_NAME = "tracks";
    static final String PUBLISHED_SUFFIX = ".ndjson";
    static final String ACTIVE_SUFFIX = ".ndjson.active";
    static final String STOP_RECORD_FILE_NAME = "last-stop.json";
    static final String STOP_RECORD_RELATIVE_PATH = TRACKS_DIR_NAME + "/" + STOP_RECORD_FILE_NAME;

    private static final int MAX_FILE_TOKEN_LENGTH = 48;
    private static final int MAX_SEGMENT_ATTEMPTS = 10_000;

    private File file;
    private String relativePath;
    private final File publishedFile;
    private final String publishedRelativePath;
    private final String bootId;
    private final FileOutputStream outputStream;
    private final BufferedWriter writer;
    private long lastElapsedRealtimeNanos;
    private int pointCount;
    private boolean closed;
    private boolean published;

    private TrackSegmentWriter(
        File file,
        String relativePath,
        File publishedFile,
        String publishedRelativePath,
        String bootId,
        long startedElapsedRealtimeNanos,
        FileOutputStream outputStream,
        BufferedWriter writer
    ) {
        this.file = file;
        this.relativePath = relativePath;
        this.publishedFile = publishedFile;
        this.publishedRelativePath = publishedRelativePath;
        this.bootId = bootId;
        this.lastElapsedRealtimeNanos = startedElapsedRealtimeNanos;
        this.outputStream = outputStream;
        this.writer = writer;
    }

    static TrackSegmentWriter open(
        File dataDir,
        String bootId,
        long startedElapsedRealtimeNanos,
        long wallClockMs
    ) throws IOException {
        if (dataDir == null) {
            throw new IOException("Application data directory is unavailable");
        }
        String normalizedBootId = normalizeBootId(bootId);
        File tracksDir = new File(dataDir, TRACKS_DIR_NAME);
        ensureDirectory(tracksDir);

        String baseName = "track-"
            + sanitizeFileToken(normalizedBootId)
            + "-"
            + Math.max(0L, startedElapsedRealtimeNanos)
            + "-"
            + Math.max(0L, wallClockMs);
        File activeTarget = null;
        File publishedTarget = null;
        for (int attempt = 1; attempt <= MAX_SEGMENT_ATTEMPTS; attempt++) {
            String suffix = attempt == 1 ? "" : "-" + attempt;
            File candidatePublished = new File(tracksDir, baseName + suffix + PUBLISHED_SUFFIX);
            File candidateActive = new File(tracksDir, baseName + suffix + ACTIVE_SUFFIX);
            if (candidatePublished.exists() || candidateActive.exists()) {
                continue;
            }
            if (candidateActive.createNewFile()) {
                activeTarget = candidateActive;
                publishedTarget = candidatePublished;
                break;
            }
        }
        if (activeTarget == null || publishedTarget == null) {
            throw new IOException("Unable to allocate a new track segment file");
        }

        FileOutputStream fileOutputStream = new FileOutputStream(activeTarget, true);
        BufferedWriter bufferedWriter = new BufferedWriter(
            new OutputStreamWriter(fileOutputStream, StandardCharsets.UTF_8)
        );
        return new TrackSegmentWriter(
            activeTarget,
            TRACKS_DIR_NAME + "/" + activeTarget.getName(),
            publishedTarget,
            TRACKS_DIR_NAME + "/" + publishedTarget.getName(),
            normalizedBootId,
            startedElapsedRealtimeNanos,
            fileOutputStream,
            bufferedWriter
        );
    }

    synchronized boolean accepts(TrackPoint point) {
        return point != null && point.isValid()
            && point.elapsedRealtimeNanos >= lastElapsedRealtimeNanos;
    }

    synchronized boolean append(TrackPoint point) throws IOException {
        if (closed) {
            throw new IOException("Track segment is already closed");
        }
        if (!accepts(point)) {
            return false;
        }
        writer.write(point.toNdjson(bootId));
        writer.newLine();
        // Flush every accepted fix so a hard process kill loses at most the
        // in-flight callback, while the stop path still performs an explicit
        // flush before closing the handle.
        writer.flush();
        lastElapsedRealtimeNanos = point.elapsedRealtimeNanos;
        pointCount++;
        return true;
    }

    synchronized void flush() throws IOException {
        if (!closed) {
            writer.flush();
            outputStream.getFD().sync();
        }
    }

    synchronized void close() throws IOException {
        if (closed) {
            return;
        }
        try {
            writer.close();
        } finally {
            closed = true;
        }
    }

    /**
     * Atomically publishes a flushed, closed non-empty segment from
     * {@code .ndjson.active} to {@code .ndjson} in the same directory so the
     * upload queue only ever enumerates complete closed segments.
     *
     * Idempotent: once published, subsequent calls return the published path.
     * An empty closed segment is never published as {@code .ndjson}.
     */
    synchronized boolean publish() throws IOException {
        if (published) {
            return true;
        }
        if (!closed) {
            throw new IOException("Cannot publish an open track segment");
        }
        if (pointCount <= 0) {
            // A closed writer with no accepted points must not leave an active
            // file behind. Never remove unexpectedly non-empty content.
            if (file.exists() && (file.length() != 0L || !file.delete())) {
                throw new IOException("Unable to remove empty track segment: " + relativePath);
            }
            return false;
        }
        if (publishedFile.exists()) {
            throw new IOException("Published track segment already exists: " + publishedRelativePath);
        }
        if (!file.renameTo(publishedFile)) {
            throw new IOException("Unable to publish track segment: " + publishedRelativePath);
        }
        file = publishedFile;
        relativePath = publishedRelativePath;
        published = true;
        return true;
    }

    synchronized boolean isPublished() {
        return published;
    }

    synchronized int getPointCount() {
        return pointCount;
    }

    synchronized boolean isClosed() {
        return closed;
    }

    String getBootId() {
        return bootId;
    }

    synchronized String getRelativePath() {
        return relativePath;
    }

    synchronized File getFile() {
        return file;
    }

    /**
     * Finalizes orphaned {@code .ndjson.active} files left behind when a
     * previous recording process was killed (force-stop or crash). It must only
     * run before a new segment is opened, when no writer in this process owns an
     * active file: a non-empty residue is published atomically as {@code .ndjson}
     * with its bytes preserved, and an empty residue is removed. An existing
     * published target is never overwritten.
     */
    static int recoverOrphanedActiveSegments(File dataDir) {
        if (dataDir == null) {
            return 0;
        }
        File[] files = new File(dataDir, TRACKS_DIR_NAME).listFiles();
        if (files == null) {
            return 0;
        }
        int recovered = 0;
        for (File file : files) {
            if (file == null || !file.isFile()) {
                continue;
            }
            String name = file.getName();
            if (!name.endsWith(ACTIVE_SUFFIX)) {
                continue;
            }
            if (file.length() == 0L) {
                if (file.delete()) {
                    recovered++;
                }
                continue;
            }
            String publishedName = name.substring(0, name.length() - ACTIVE_SUFFIX.length())
                + PUBLISHED_SUFFIX;
            File published = new File(file.getParentFile(), publishedName);
            if (!published.exists() && file.renameTo(published)) {
                recovered++;
            }
        }
        return recovered;
    }

    /**
     * Atomically replaces {@code tracks/last-stop.json}. The temporary file is
     * fsynced before the rename so a stop reason survives process death.
     */
    static File writeStopRecord(File dataDir, StopRecord record) throws IOException {
        if (dataDir == null) {
            throw new IOException("Application data directory is unavailable");
        }
        if (record == null) {
            throw new IOException("Stop record is missing");
        }
        File tracksDir = ensureDirectory(new File(dataDir, TRACKS_DIR_NAME));
        File target = new File(tracksDir, STOP_RECORD_FILE_NAME);
        File temporary = new File(tracksDir, STOP_RECORD_FILE_NAME + ".tmp");
        byte[] payload = (record.toJson() + "\n").getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(payload);
            output.flush();
            output.getFD().sync();
        }
        // On Android/Linux rename(2) replaces the target atomically. Windows
        // (the PC JUnit host) refuses to rename over an existing file, so fall
        // back to delete + rename there only when the atomic replace fails.
        if (!temporary.renameTo(target)) {
            if (!(target.exists() && target.delete() && temporary.renameTo(target))) {
                temporary.delete();
                throw new IOException("Unable to persist the stop record");
            }
        }
        return target;
    }

    static StopRecord readStopRecord(File dataDir) {
        if (dataDir == null) {
            return null;
        }
        File target = new File(new File(dataDir, TRACKS_DIR_NAME), STOP_RECORD_FILE_NAME);
        if (!target.isFile()) {
            return null;
        }
        StringBuilder contents = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
            new InputStreamReader(new FileInputStream(target), StandardCharsets.UTF_8)
        )) {
            String line;
            while ((line = reader.readLine()) != null) {
                contents.append(line);
            }
        } catch (IOException | RuntimeException error) {
            return null;
        }
        return StopRecord.fromJson(contents.toString());
    }

    /**
     * Removes the previous session's stop record when a new recording starts,
     * so a hard-killed new session is reported as interrupted/unknown rather
     * than inheriting an older session's stop reason.
     */
    static void clearStopRecord(File dataDir) {
        if (dataDir == null) {
            return;
        }
        File target = new File(new File(dataDir, TRACKS_DIR_NAME), STOP_RECORD_FILE_NAME);
        if (target.exists()) {
            target.delete();
        }
    }

    static File ensureDirectory(File directory) throws IOException {
        if (!directory.exists() && !directory.mkdirs() && !directory.isDirectory()) {
            throw new IOException("Unable to create directory: " + directory.getAbsolutePath());
        }
        if (!directory.isDirectory()) {
            throw new IOException("Not a directory: " + directory.getAbsolutePath());
        }
        return directory;
    }

    private static String normalizeBootId(String bootId) {
        if (bootId == null) {
            return "unknown-boot";
        }
        String trimmed = bootId.trim();
        return trimmed.isEmpty() ? "unknown-boot" : trimmed;
    }

    private static String sanitizeFileToken(String value) {
        StringBuilder safe = new StringBuilder();
        for (int i = 0; i < value.length() && safe.length() < MAX_FILE_TOKEN_LENGTH; i++) {
            char ch = value.charAt(i);
            boolean allowed = (ch >= 'a' && ch <= 'z')
                || (ch >= 'A' && ch <= 'Z')
                || (ch >= '0' && ch <= '9')
                || ch == '.'
                || ch == '_'
                || ch == '-';
            safe.append(allowed ? ch : '_');
        }
        return safe.length() == 0 ? "boot" : safe.toString();
    }

    static String jsonString(String value) {
        if (value == null) {
            return "null";
        }
        StringBuilder out = new StringBuilder(value.length() + 2);
        out.append('"');
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            switch (ch) {
                case '"':
                    out.append("\\\"");
                    break;
                case '\\':
                    out.append("\\\\");
                    break;
                case '\n':
                    out.append("\\n");
                    break;
                case '\r':
                    out.append("\\r");
                    break;
                case '\t':
                    out.append("\\t");
                    break;
                default:
                    if (ch < 0x20) {
                        out.append(String.format(Locale.US, "\\u%04x", (int) ch));
                    } else {
                        out.append(ch);
                    }
            }
        }
        return out.append('"').toString();
    }

    private static String extractStringField(String json, String key) {
        String marker = "\"" + key + "\":";
        int index = json.indexOf(marker);
        if (index < 0) {
            return null;
        }
        int pos = index + marker.length();
        while (pos < json.length() && Character.isWhitespace(json.charAt(pos))) {
            pos++;
        }
        if (pos >= json.length() || json.startsWith("null", pos)) {
            return null;
        }
        if (json.charAt(pos) != '"') {
            return null;
        }
        pos++;
        StringBuilder out = new StringBuilder();
        while (pos < json.length()) {
            char ch = json.charAt(pos++);
            if (ch == '"') {
                return out.toString();
            }
            if (ch != '\\') {
                out.append(ch);
                continue;
            }
            if (pos >= json.length()) {
                return null;
            }
            char escaped = json.charAt(pos++);
            switch (escaped) {
                case '"':
                    out.append('"');
                    break;
                case '\\':
                    out.append('\\');
                    break;
                case '/':
                    out.append('/');
                    break;
                case 'b':
                    out.append('\b');
                    break;
                case 'f':
                    out.append('\f');
                    break;
                case 'n':
                    out.append('\n');
                    break;
                case 'r':
                    out.append('\r');
                    break;
                case 't':
                    out.append('\t');
                    break;
                case 'u':
                    if (pos + 4 > json.length()) {
                        return null;
                    }
                    try {
                        out.append((char) Integer.parseInt(json.substring(pos, pos + 4), 16));
                    } catch (NumberFormatException error) {
                        return null;
                    }
                    pos += 4;
                    break;
                default:
                    return null;
            }
        }
        return null;
    }

    private static Long extractLongField(String json, String key) {
        String marker = "\"" + key + "\":";
        int index = json.indexOf(marker);
        if (index < 0) {
            return null;
        }
        int pos = index + marker.length();
        while (pos < json.length() && Character.isWhitespace(json.charAt(pos))) {
            pos++;
        }
        int start = pos;
        if (pos < json.length() && json.charAt(pos) == '-') {
            pos++;
        }
        int digitsStart = pos;
        while (pos < json.length() && Character.isDigit(json.charAt(pos))) {
            pos++;
        }
        if (pos == digitsStart) {
            return null;
        }
        try {
            return Long.parseLong(json.substring(start, pos));
        } catch (NumberFormatException error) {
            return null;
        }
    }

    static final class TrackPoint {
        final double lat;
        final double lng;
        final double accuracy;
        final long timestamp;
        final long elapsedRealtimeNanos;
        final String provider;

        TrackPoint(
            double lat,
            double lng,
            double accuracy,
            long timestamp,
            long elapsedRealtimeNanos,
            String provider
        ) {
            this.lat = lat;
            this.lng = lng;
            this.accuracy = accuracy;
            this.timestamp = timestamp;
            this.elapsedRealtimeNanos = elapsedRealtimeNanos;
            this.provider = provider != null ? provider : "unknown";
        }

        boolean isValid() {
            if (Double.isNaN(lat) || Double.isInfinite(lat) || lat < -90.0 || lat > 90.0) {
                return false;
            }
            if (Double.isNaN(lng) || Double.isInfinite(lng) || lng < -180.0 || lng > 180.0) {
                return false;
            }
            if (Double.isNaN(accuracy) || Double.isInfinite(accuracy) || accuracy < 0.0) {
                return false;
            }
            return elapsedRealtimeNanos >= 0L;
        }

        String toNdjson(String bootId) {
            return "{\"bootId\":" + jsonString(bootId)
                + ",\"elapsedRealtimeNanos\":" + elapsedRealtimeNanos
                + ",\"lat\":" + lat
                + ",\"lng\":" + lng
                + ",\"accuracy\":" + accuracy
                + ",\"provider\":" + jsonString(provider)
                + ",\"timestamp\":" + timestamp
                + "}";
        }
    }

    static final class StopRecord {
        final String reason;
        final String bootId;
        final String segmentFile;
        final int pointCount;
        final long stoppedAtWallMs;
        final long startedElapsedRealtimeNanos;

        StopRecord(
            String reason,
            String bootId,
            String segmentFile,
            int pointCount,
            long stoppedAtWallMs,
            long startedElapsedRealtimeNanos
        ) {
            this.reason = reason;
            this.bootId = bootId;
            this.segmentFile = segmentFile;
            this.pointCount = pointCount;
            this.stoppedAtWallMs = stoppedAtWallMs;
            this.startedElapsedRealtimeNanos = startedElapsedRealtimeNanos;
        }

        String toJson() {
            return "{\"reason\":" + jsonString(reason)
                + ",\"bootId\":" + jsonString(bootId)
                + ",\"segmentFile\":" + jsonString(segmentFile)
                + ",\"pointCount\":" + pointCount
                + ",\"stoppedAtWallMs\":" + stoppedAtWallMs
                + ",\"startedElapsedRealtimeNanos\":" + startedElapsedRealtimeNanos
                + "}";
        }

        static StopRecord fromJson(String json) {
            if (json == null || json.trim().isEmpty()) {
                return null;
            }
            String reason = extractStringField(json, "reason");
            String bootId = extractStringField(json, "bootId");
            String segmentFile = extractStringField(json, "segmentFile");
            Long pointCount = extractLongField(json, "pointCount");
            Long stoppedAtWallMs = extractLongField(json, "stoppedAtWallMs");
            Long startedElapsedRealtimeNanos = extractLongField(json, "startedElapsedRealtimeNanos");
            if (
                reason == null
                    || bootId == null
                    || pointCount == null
                    || stoppedAtWallMs == null
                    || startedElapsedRealtimeNanos == null
                    || pointCount < 0
                    || pointCount > Integer.MAX_VALUE
            ) {
                return null;
            }
            return new StopRecord(
                reason,
                bootId,
                segmentFile,
                (int) pointCount.longValue(),
                stoppedAtWallMs.longValue(),
                startedElapsedRealtimeNanos.longValue()
            );
        }
    }
}
