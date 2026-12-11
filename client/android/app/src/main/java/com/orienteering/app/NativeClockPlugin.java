package com.orienteering.app;

import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Exposes the monotonic clock reading and the boot identity in a single call so
 * the race engine can stamp start, captures and finish without a torn pair
 * (wall clock drifting between two bridge round-trips).
 *
 * See docs/TECH_PLAN.md §4.5 and §7.3: ranking uses
 * {@link SystemClock#elapsedRealtime()} deltas; the wall clock is display-only.
 */
@CapacitorPlugin(name = "NativeClock")
public class NativeClockPlugin extends Plugin {
    @PluginMethod
    public void getSnapshot(PluginCall call) {
        long elapsedMs = SystemClock.elapsedRealtime();
        long wallClockMs = System.currentTimeMillis();

        JSObject ret = new JSObject();
        ret.put("bootId", BootIdentity.getBootId(getContext()));
        ret.put("elapsedMs", elapsedMs);
        ret.put("wallClockMs", wallClockMs);
        call.resolve(ret);
    }
}
