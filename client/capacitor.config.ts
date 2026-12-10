import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.orienteering.app',
  appName: 'Orienteering',
  webDir: 'dist-mobile',
  server: {
    // Use http://localhost so WebView can talk to LAN PC servers over cleartext HTTP without mixed-content blocking.
    androidScheme: 'http',
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
