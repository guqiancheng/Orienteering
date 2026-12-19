package com.orienteering.sim.location;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Trampoline activity used by the test driver to forward a route plan to the
 * independent foreground feed service. It renders nothing and finishes at
 * once; because it is started explicitly by shell it also works when the
 * package is in the stopped state right after installation.
 */
public final class FeedController extends Activity {
    static final String ACTION_START = "com.orienteering.sim.location.START";
    static final String ACTION_STOP = "com.orienteering.sim.location.STOP";
    static final String EXTRA_CONFIG_B64 = "config_b64";

    /**
     * Validated route plan. The plan is pure data; the feed service never reads
     * the runner app's storage or network.
     */
    static final class Config {
        static final String SHAPE_LOOP = "loop";
        static final String SHAPE_OUT_BACK = "out-back";
        static final String SHAPE_LINE = "line";
        static final String SHAPE_CHECKPOINT = "checkpoint";

        final String routeId;
        final double lat;
        final double lng;
        final double speedMps;
        final double headingDeg;
        final String shape;
        final double legMeters;
        final double driftMeters;
        final double driftPeriodS;
        final double pauseEveryS;
        final double pauseDurationS;
        final double seedPhase;
        final long intervalMs;
        final long startDelayMs;
        final long durationMs;

        private Config(JSONObject o) throws Exception {
            routeId = o.optString("id", "sim-route");
            lat = requireRange(o, "lat", -85.0, 85.0, 40.0);
            lng = requireRange(o, "lng", -180.0, 180.0, 116.3);
            speedMps = requireRange(o, "speedMps", 0.5, 8.0, 3.5);
            headingDeg = o.optDouble("headingDeg", 0.0);
            String rawShape = o.optString("shape", SHAPE_LOOP);
            if (!SHAPE_CHECKPOINT.equals(rawShape) && !SHAPE_LOOP.equals(rawShape) && !SHAPE_OUT_BACK.equals(rawShape) && !SHAPE_LINE.equals(rawShape)) {
                throw new IllegalArgumentException("Unsupported shape: " + rawShape);
            }
            shape = rawShape;
            legMeters = requireRange(o, "legMeters", 20.0, 20000.0, 600.0);
            driftMeters = requireRange(o, "driftMeters", 0.0, 30.0, 8.0);
            driftPeriodS = requireRange(o, "driftPeriodS", 5.0, 600.0, 45.0);
            pauseEveryS = requireRange(o, "pauseEveryS", 0.0, 3600.0, 0.0);
            pauseDurationS = requireRange(o, "pauseDurationS", 0.0, 600.0, 0.0);
            seedPhase = o.optDouble("seedPhase", 0.4);
            intervalMs = (long) requireRange(o, "intervalMs", 200.0, 5000.0, 1000.0);
            startDelayMs = (long) requireRange(o, "startDelayMs", 0.0, 600000.0, 0.0);
            durationMs = (long) requireRange(o, "durationMs", 1000.0, 3900000.0, 2400000.0);
        }

        static Config fromBase64(String configBase64) throws Exception {
            if (configBase64 == null || configBase64.trim().isEmpty()) {
                return new Config(new JSONObject());
            }
            byte[] raw = Base64.decode(configBase64.trim(), Base64.URL_SAFE | Base64.NO_WRAP);
            String json = new String(raw, StandardCharsets.UTF_8);
            return new Config(new JSONObject(json));
        }

        private static double requireRange(JSONObject o, String key, double min, double max, double fallback) {
            double value = o.has(key) ? o.optDouble(key, Double.NaN) : fallback;
            if (Double.isNaN(value) || Double.isInfinite(value) || value < min || value > max) {
                throw new IllegalArgumentException("Invalid " + key + ": " + value);
            }
            return value;
        }

        String toStatusJson() {
            try {
                JSONObject o = new JSONObject();
                o.put("routeId", routeId);
                o.put("lat", lat);
                o.put("lng", lng);
                o.put("speedMps", speedMps);
                o.put("headingDeg", headingDeg);
                o.put("shape", shape);
                o.put("legMeters", legMeters);
                o.put("driftMeters", driftMeters);
                o.put("driftPeriodS", driftPeriodS);
                o.put("pauseEveryS", pauseEveryS);
                o.put("pauseDurationS", pauseDurationS);
                o.put("intervalMs", intervalMs);
                o.put("startDelayMs", startDelayMs);
                o.put("durationMs", durationMs);
                return o.toString();
            } catch (Exception ex) {
                return "{}";
            }
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent incoming = getIntent();
        String action = incoming != null ? incoming.getAction() : null;
        Intent service = new Intent(this, LocationFeedService.class);
        if (ACTION_STOP.equals(action)) {
            service.setAction(LocationFeedService.ACTION_STOP);
            startService(service);
        } else {
            service.setAction(LocationFeedService.ACTION_START);
            if (incoming != null) {
                service.putExtra(EXTRA_CONFIG_B64, incoming.getStringExtra(EXTRA_CONFIG_B64));
            }
            startForegroundService(service);
        }
        finish();
    }
}
