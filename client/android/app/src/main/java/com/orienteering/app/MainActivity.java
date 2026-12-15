package com.orienteering.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeGpsPlugin.class);
        registerPlugin(NativeClockPlugin.class);
        registerPlugin(NativeQrScannerPlugin.class);
        registerPlugin(NativeCompassPlugin.class);
        super.onCreate(savedInstanceState);

        getBridge().getWebView().setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                String[] resources = request.getResources();
                boolean isVideoOnly = resources.length == 1
                    && PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0]);
                if (
                    isVideoOnly
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                            == PackageManager.PERMISSION_GRANTED
                ) {
                    // The native scanner permission flow has already completed. Grant the
                    // WebView resource directly instead of launching a second runtime request.
                    request.grant(resources);
                    return;
                }
                super.onPermissionRequest(request);
            }
        });
    }
}
