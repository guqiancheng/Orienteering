package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TrackRecorderGateTest {
    @Test
    public void acceptsOnlyWhenVisibleFineLocationNotificationsAndExactAlarmAreReady() {
        assertNull(TrackRecorderGate.checkStart(true, true, true, true, true));
        assertNull(TrackRecorderGate.checkStart(true, true, false, true, true));
    }

    @Test
    public void rejectsWhenActivityIsNotVisibleEvenIfPermissionsAreReady() {
        assertEquals(
            TrackRecorderGate.REASON_ACTIVITY_NOT_VISIBLE,
            TrackRecorderGate.checkStart(false, true, true, true, true)
        );
    }

    @Test
    public void rejectsWhenFineLocationIsMissing() {
        assertEquals(
            TrackRecorderGate.REASON_FINE_LOCATION_REQUIRED,
            TrackRecorderGate.checkStart(true, false, false, true, true)
        );
    }

    @Test
    public void rejectsCoarseOnlyEvenWhenEverythingElseIsReady() {
        assertEquals(
            TrackRecorderGate.REASON_COARSE_ONLY_REJECTED,
            TrackRecorderGate.checkStart(true, false, true, true, true)
        );
    }

    @Test
    public void rejectsWhenNotificationPermissionIsMissingAfterFineGrant() {
        assertEquals(
            TrackRecorderGate.REASON_NOTIFICATION_PERMISSION_REQUIRED,
            TrackRecorderGate.checkStart(true, true, true, false, true)
        );
    }

    @Test
    public void rejectsWhenExactAlarmAccessIsMissingAfterOtherPermissions() {
        assertEquals(
            TrackRecorderGate.REASON_EXACT_ALARM_PERMISSION_REQUIRED,
            TrackRecorderGate.checkStart(true, true, true, true, false)
        );
    }

    @Test
    public void notificationRuntimePermissionOnlyAppliesFromApi33() {
        assertTrue(TrackRecorderGate.isNotificationPermissionGranted(22, false));
        assertTrue(TrackRecorderGate.isNotificationPermissionGranted(32, false));
        assertFalse(TrackRecorderGate.isNotificationPermissionGranted(33, false));
        assertTrue(TrackRecorderGate.isNotificationPermissionGranted(33, true));
        assertTrue(TrackRecorderGate.isNotificationPermissionGranted(34, true));
    }
}
