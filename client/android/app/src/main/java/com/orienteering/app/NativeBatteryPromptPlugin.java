package com.orienteering.app;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Battery optimization guidance bridge. It only reads the exemption state and
 * opens the system settings screen; it never requests
 * {@code REQUEST_IGNORE_BATTERY_OPTIMIZATIONS}, so the release manifest stays
 * free of sensitive permissions.
 */
@CapacitorPlugin(name = "NativeBatteryPrompt")
public class NativeBatteryPromptPlugin extends Plugin {

    @PluginMethod
    public void isIgnoringBatteryOptimizations(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignoring", isIgnoringBatteryOptimizations(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void openBatteryOptimizationSettings(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("opened", openBatteryOptimizationSettings(getContext()));
        call.resolve(ret);
    }

    static boolean isIgnoringBatteryOptimizations(Context context) {
        if (context == null) {
            return true;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            // Pre-API 23 devices have no battery optimization whitelist to prompt for.
            return true;
        }
        PowerManager powerManager =
            (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (powerManager == null) {
            return true;
        }
        return powerManager.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    static boolean openBatteryOptimizationSettings(Context context) {
        if (context == null) {
            return false;
        }
        Intent batterySettings = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        if (startSettingsActivity(context, batterySettings)) {
            return true;
        }
        Intent appDetails = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.getPackageName(), null)
        );
        return startSettingsActivity(context, appDetails);
    }

    private static boolean startSettingsActivity(Context context, Intent intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException error) {
            return false;
        }
    }
}
