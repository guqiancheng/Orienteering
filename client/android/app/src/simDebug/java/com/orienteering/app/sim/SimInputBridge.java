package com.orienteering.app.sim;

import android.Manifest;
import android.app.AppOpsManager;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import android.webkit.JavascriptInterface;
import androidx.core.content.ContextCompat;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Read-only diagnostics bridge for the SIM-DEBUG build only.
 *
 * It reports: device/build identity, the LocationManager readout with
 * provenance (provider, age, mock flag, app-op state) and the native track
 * recorder status / segment file summaries. It exposes no generic execution
 * entry, performs no writes and is never compiled into Release.
 */
public final class SimInputBridge {
    private final Context context;

    SimInputBridge(Context context) {
        this.context = context.getApplicationContext();
    }

    @JavascriptInterface
    public String deviceInfo() {
        try {
            JSONObject out = new JSONObject();
            out.put("source", "sim-input-bridge");
            out.put("packageName", context.getPackageName());
            out.put("versionName", context.getPackageManager().getPackageInfo(
                context.getPackageName(), 0
            ).versionName);
            out.put("versionCode", context.getPackageManager().getPackageInfo(
                context.getPackageName(), 0
            ).getLongVersionCode());
            ApplicationInfo info = context.getApplicationInfo();
            out.put("debuggable", (info.flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
            out.put("model", Build.MODEL);
            out.put("sdkInt", Build.VERSION.SDK_INT);
            out.put("webViewDebuggingEnabled", true);
            out.put("systemClockElapsedRealtimeNanos", SystemClock.elapsedRealtimeNanos());
            return out.toString();
        } catch (Exception ex) {
            return errorJson("deviceInfo", ex);
        }
    }

    @JavascriptInterface
    public String locationReadout() {
        try {
            LocationManager manager = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
            JSONObject out = new JSONObject();
            out.put("source", "android-location-manager");
            out.put("packageName", context.getPackageName());
            out.put("hasFinePermission", ContextCompat.checkSelfPermission(
                context, Manifest.permission.ACCESS_FINE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED);
            out.put("hasCoarsePermission", ContextCompat.checkSelfPermission(
                context, Manifest.permission.ACCESS_COARSE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED);
            out.put("gpsProviderEnabled", isProviderEnabled(manager, LocationManager.GPS_PROVIDER));
            out.put("networkProviderEnabled", isProviderEnabled(manager, LocationManager.NETWORK_PROVIDER));
            out.put("mockLocationAppOp", describeAppOp(AppOpsManager.OPSTR_MOCK_LOCATION));
            JSONArray fixes = new JSONArray();
            if (manager != null) {
                for (String provider : new String[] { LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) {
                    try {
                        Location fix = manager.getLastKnownLocation(provider);
                        if (fix != null) {
                            JSONObject item = new JSONObject();
                            item.put("source", "android-location-manager");
                            item.put("provider", fix.getProvider());
                            item.put("lat", fix.getLatitude());
                            item.put("lng", fix.getLongitude());
                            item.put("accuracy", fix.hasAccuracy() ? (double) fix.getAccuracy() : JSONObject.NULL);
                            item.put("elapsedRealtimeNanos", fix.getElapsedRealtimeNanos());
                            item.put("timeMs", fix.getTime());
                            item.put("isMock", isMockLocation(fix));
                            item.put("ageMs", fix.getElapsedRealtimeNanos() > 0L
                                ? (SystemClock.elapsedRealtimeNanos() - fix.getElapsedRealtimeNanos()) / 1_000_000.0
                                : JSONObject.NULL);
                            fixes.put(item);
                        }
                    } catch (SecurityException | IllegalArgumentException ignored) {}
                }
            }
            out.put("fixes", fixes);
            return out.toString();
        } catch (Exception ex) {
            return errorJson("locationReadout", ex);
        }
    }

    @JavascriptInterface
    public String trackStatus() {
        try {
            Class<?> serviceClass = Class.forName("com.orienteering.app.TrackRecorderService");
            Method method = serviceClass.getDeclaredMethod("getStatusSnapshot", Context.class);
            method.setAccessible(true);
            Object snapshot = method.invoke(null, context);
            JSONObject out = new JSONObject();
            out.put("source", "track-recorder-service");
            if (snapshot != null) {
                out.put("state", readString(snapshot, "state"));
                out.put("recording", readBoolean(snapshot, "recording"));
                out.put("bootId", readString(snapshot, "bootId"));
                out.put("segmentFile", readString(snapshot, "segmentFile"));
                out.put("pointCount", readInt(snapshot, "pointCount"));
                out.put("stopReason", readString(snapshot, "stopReason"));
                out.put("stopRecordFile", readString(snapshot, "stopRecordFile"));
            }
            return out.toString();
        } catch (Exception ex) {
            return errorJson("trackStatus", ex);
        }
    }

    @JavascriptInterface
    public String tracksSummary() {
        try {
            JSONObject out = new JSONObject();
            out.put("source", "app-private-files");
            out.put("dataDir", context.getFilesDir().getAbsolutePath());
            File tracksDir = new File(context.getFilesDir(), "tracks");
            JSONArray files = new JSONArray();
            File[] children = tracksDir.listFiles();
            if (children != null) {
                Arrays.sort(children, (a, b) -> a.getName().compareTo(b.getName()));
                for (File child : children) {
                    if (!child.isFile()) {
                        continue;
                    }
                    JSONObject item = new JSONObject();
                    item.put("name", child.getName());
                    item.put("sizeBytes", child.length());
                    item.put("sha256", sha256(child));
                    item.put("active", child.getName().endsWith(".ndjson.active"));
                    item.put("published", child.getName().endsWith(".ndjson"));
                    if (child.getName().endsWith(".ndjson") || child.getName().endsWith(".ndjson.active")) {
                        Summary summary = summarizeLines(child);
                        item.put("lineCount", summary.lineCount);
                        item.put("firstLine", summary.firstLine);
                        item.put("lastLine", summary.lastLine);
                    }
                    files.put(item);
                }
            }
            out.put("files", files);
            return out.toString();
        } catch (Exception ex) {
            return errorJson("tracksSummary", ex);
        }
    }

    private static final class Summary {
        int lineCount;
        String firstLine = "";
        String lastLine = "";
    }

    private static Summary summarizeLines(File file) throws Exception {
        Summary summary = new Summary();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
            new FileInputStream(file), StandardCharsets.UTF_8
        ))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) {
                    continue;
                }
                summary.lineCount++;
                if (summary.lineCount == 1) {
                    summary.firstLine = truncate(line, 400);
                }
                summary.lastLine = truncate(line, 400);
            }
        }
        return summary;
    }

    private static String truncate(String value, int max) {
        return value.length() <= max ? value : value.substring(0, max);
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[8192];
        try (FileInputStream in = new FileInputStream(file)) {
            int read;
            while ((read = in.read(buffer)) > 0) {
                digest.update(buffer, 0, read);
            }
        }
        StringBuilder out = new StringBuilder();
        for (byte b : digest.digest()) {
            out.append(String.format("%02x", b));
        }
        return out.toString();
    }

    private boolean isProviderEnabled(LocationManager manager, String provider) {
        if (manager == null) {
            return false;
        }
        try {
            return manager.isProviderEnabled(provider);
        } catch (RuntimeException ex) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private String describeAppOp(String op) {
        try {
            AppOpsManager appOps = (AppOpsManager) context.getSystemService(Context.APP_OPS_SERVICE);
            if (appOps == null) {
                return "unknown";
            }
            int mode;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                mode = appOps.unsafeCheckOpNoThrow(op, Process.myUid(), context.getPackageName());
            } else {
                mode = appOps.checkOpNoThrow(op, Process.myUid(), context.getPackageName());
            }
            switch (mode) {
                case AppOpsManager.MODE_ALLOWED:
                    return "allow";
                case AppOpsManager.MODE_IGNORED:
                    return "ignore";
                case AppOpsManager.MODE_ERRORED:
                    return "deny";
                case AppOpsManager.MODE_FOREGROUND:
                    return "foreground";
                default:
                    return "default";
            }
        } catch (RuntimeException ex) {
            return "unknown";
        }
    }

    @SuppressWarnings("deprecation")
    private static boolean isMockLocation(Location location) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return location.isMock();
        }
        return location.isFromMockProvider();
    }

    private static String readString(Object target, String fieldName) throws Exception {
        Field field = target.getClass().getDeclaredField(fieldName);
        field.setAccessible(true);
        Object value = field.get(target);
        if (value == null) {
            return null;
        }
        return String.valueOf(value);
    }

    private static boolean readBoolean(Object target, String fieldName) throws Exception {
        Field field = target.getClass().getDeclaredField(fieldName);
        field.setAccessible(true);
        return field.getBoolean(target);
    }

    private static int readInt(Object target, String fieldName) throws Exception {
        Field field = target.getClass().getDeclaredField(fieldName);
        field.setAccessible(true);
        return field.getInt(target);
    }

    private static String errorJson(String method, Exception ex) {
        try {
            JSONObject out = new JSONObject();
            out.put("source", "sim-input-bridge");
            out.put("method", method);
            out.put("error", ex.getClass().getSimpleName() + ": " + ex.getMessage());
            return out.toString();
        } catch (Exception ignored) {
            return "{\"error\":\"serialization_failed\"}";
        }
    }
}
