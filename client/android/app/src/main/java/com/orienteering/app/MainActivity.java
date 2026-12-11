package com.orienteering.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeGpsPlugin.class);
        registerPlugin(NativeClockPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
