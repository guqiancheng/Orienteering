package com.orienteering.app.sim;

import android.os.Bundle;
import android.webkit.WebView;
import com.orienteering.app.MainActivity;

/**
 * SIM-DEBUG launcher activity. It can stay visible over keyguard but never
 * dismisses the keyguard or changes system settings. Only this test variant
 * enables WebView inspection (target PID CDP) and attaches the read-only
 * hardware readout bridge.
 */
public final class SimInputInstaller extends MainActivity {
    private void installBridge() {
        WebView.setWebContentsDebuggingEnabled(true);
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.addJavascriptInterface(new SimInputBridge(this), "__simInputBridge");
        }
    }

    @Override
    protected void load() {
        installBridge();
        super.load();
    }

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        // The load() override normally attaches before the first navigation; keep this idempotent fallback.
        installBridge();
    }
}
