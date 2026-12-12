import type { CapacitorConfig } from '@capacitor/cli';

// CAP_RELEASE=1 builds the signed-HTTPS release profile; the default keeps the
// LAN debug profile (cleartext HTTP to a development PC server).
const release = process.env.CAP_RELEASE === '1' || process.env.CAP_RELEASE === 'true';

const config: CapacitorConfig = {
  appId: 'com.orienteering.app',
  appName: 'Orienteering',
  webDir: 'dist-mobile',
  server: release
    ? {
        androidScheme: 'https',
        cleartext: false,
      }
    : {
        // Use http://localhost so WebView can talk to LAN PC servers over cleartext HTTP without mixed-content blocking.
        androidScheme: 'http',
        cleartext: true,
      },
  android: {
    allowMixedContent: !release,
  },
};

export default config;
