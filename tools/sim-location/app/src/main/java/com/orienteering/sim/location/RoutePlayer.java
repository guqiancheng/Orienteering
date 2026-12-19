package com.orienteering.sim.location;

import android.location.Location;
import android.os.SystemClock;

/**
 * Deterministic walking/running route used as hardware input: configurable
 * pace (3-6 min/km), curves, pauses, out-and-back turns and a slow 3-15 m drift.
 */
final class RoutePlayer {
    static final class Sample {
        final double lat;
        final double lng;
        final double accuracy;
        final double speedMps;
        final boolean moving;
        final double distanceMeters;
        final double routeTSeconds;
        final Location location;

        Sample(
            double lat,
            double lng,
            double accuracy,
            double speedMps,
            boolean moving,
            double distanceMeters,
            double routeTSeconds,
            Location location
        ) {
            this.lat = lat;
            this.lng = lng;
            this.accuracy = accuracy;
            this.speedMps = speedMps;
            this.moving = moving;
            this.distanceMeters = distanceMeters;
            this.routeTSeconds = routeTSeconds;
            this.location = location;
        }
    }

    private RoutePlayer() {}

    static Sample sample(FeedController.Config c, double seconds, Location origin) {
        double t = Math.max(0.0, seconds);
        double movingSeconds;
        boolean moving;
        if (c.pauseEveryS > 0.0 && c.pauseDurationS > 0.0) {
            double cycle = c.pauseEveryS + c.pauseDurationS;
            double fullCycles = Math.floor(t / cycle);
            double remainder = t - fullCycles * cycle;
            movingSeconds = fullCycles * c.pauseEveryS + Math.min(remainder, c.pauseEveryS);
            moving = remainder < c.pauseEveryS;
        } else {
            movingSeconds = t;
            moving = true;
        }
        double distance = movingSeconds * c.speedMps;

        double east;
        double north;
        double headingRad = Math.toRadians(c.headingDeg);
        double startLat = origin == null ? c.lat : origin.getLatitude();
        double startLng = origin == null ? c.lng : origin.getLongitude();
        if (FeedController.Config.SHAPE_CHECKPOINT.equals(c.shape)) {
            double dx = (c.lng - startLng) * 111320.0 * Math.cos(Math.toRadians(startLat));
            double dy = (c.lat - startLat) * 110540.0;
            double length = Math.hypot(dx, dy);
            moving = distance < length;
            distance = Math.min(distance, length);
            double fraction = length == 0 ? 1 : distance / length;
            east = dx * fraction;
            north = dy * fraction;
        } else if (FeedController.Config.SHAPE_OUT_BACK.equals(c.shape)) {
            double leg = Math.max(10.0, c.legMeters);
            double period = 2.0 * leg;
            double phase = distance % period;
            double along = phase <= leg ? phase : period - phase;
            east = along * Math.sin(headingRad);
            north = along * Math.cos(headingRad);
        } else if (FeedController.Config.SHAPE_LINE.equals(c.shape)) {
            east = distance * Math.sin(headingRad);
            north = distance * Math.cos(headingRad);
        } else {
            double circumference = Math.max(20.0, c.legMeters);
            double radius = circumference / (2.0 * Math.PI);
            double angle = distance / circumference * 2.0 * Math.PI;
            double baseAngle = headingRad;
            double localEast = radius * Math.sin(angle);
            double localNorth = radius * (1.0 - Math.cos(angle));
            east = localEast * Math.cos(baseAngle) + localNorth * Math.sin(baseAngle);
            north = -localEast * Math.sin(baseAngle) + localNorth * Math.cos(baseAngle);
        }

        // Slow correlated drift, bounded by ~1.05 * driftMeters.
        double driftEast = c.driftMeters * 0.6 * Math.sin(2.0 * Math.PI * t / c.driftPeriodS + c.seedPhase);
        double driftNorth = c.driftMeters * 0.45 * Math.sin(
            2.0 * Math.PI * t / (c.driftPeriodS * 1.37) + 0.7 + c.seedPhase * 0.5
        );
        // Blend in drift from the previous actual fix; never jump at a leg boundary.
        double ramp = Math.min(1.0, t / 10.0);
        east += driftEast * ramp;
        north += driftNorth * ramp;
        double lat = startLat + north / 110540.0;
        double lng = startLng + east / (111320.0 * Math.cos(Math.toRadians(startLat)));
        // Constant accuracy keeps the newest fix preferred over stale cached fixes in the app.
        double accuracy = 4.0;

        Location location = new Location("gps");
        location.setLatitude(lat);
        location.setLongitude(lng);
        location.setTime(System.currentTimeMillis());
        location.setElapsedRealtimeNanos(SystemClock.elapsedRealtimeNanos());
        location.setAccuracy((float) accuracy);
        location.setSpeed((float) (moving ? c.speedMps : 0.0));
        if (moving && c.speedMps > 0.0) {
            location.setBearing((float) Math.toDegrees(Math.atan2(east, north)));
        }
        return new Sample(
            lat,
            lng,
            accuracy,
            moving ? c.speedMps : 0.0,
            moving,
            distance,
            t,
            location
        );
    }
}
