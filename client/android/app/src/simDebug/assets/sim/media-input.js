// Installed by the SIM-DEVICE driver via CDP into the SIM-DEBUG WebView only.
// The real scanner component (getUserMedia + ZXing) and the real Capacitor
// Camera plugin call path are preserved; only the raw frame/JPEG bytes come
// from the driver-provided fixtures. Provenance is recorded on window.simMedia.
(() => {
  if (window.simMedia) return;
  const state = (window.simMedia = {
    source: 'sim-debug-cdp-media-input',
    installedAt: Date.now(),
    captures: 0,
    scans: 0,
    qr: null,
    jpeg: null,
  });

  const install = () => {
    const cap = window.Capacitor;
    if (!cap || typeof cap.nativePromise !== 'function') return false;
    if (!cap.__simMediaPatched) {
      cap.__simMediaPatched = true;
      const native = cap.nativePromise.bind(cap);
      cap.nativePromise = async (plugin, method, args) => {
        if (plugin !== 'Camera' || method !== 'getPhoto') {
          return native(plugin, method, args);
        }
        if (!String(state.jpeg || '').startsWith('data:image/jpeg;base64,')) {
          throw new Error('SIM_PHOTO_NOT_SET');
        }
        state.captures++;
        return {
          webPath: state.jpeg,
          format: 'jpeg',
          source: state.source,
        };
      };
    }
    const media = navigator.mediaDevices || (navigator.mediaDevices = {});
    if (!media.__simMediaPatched) {
      media.__simMediaPatched = true;
      media.getUserMedia = async (constraints) => {
        const wantsVideo = Boolean(constraints && constraints.video);
        if (!wantsVideo) throw new Error('SIM_AUDIO_UNSUPPORTED');
        if (!String(state.qr || '').startsWith('data:image/png;base64,')) {
          throw new Error('SIM_QR_NOT_SET');
        }
        state.scans++;
        const image = new Image();
        image.src = state.qr;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 640;
        const ctx = canvas.getContext('2d');
        const stream = canvas.captureStream(12);
        const draw = () => {
          ctx.fillStyle = 'white';
          ctx.fillRect(0, 0, 640, 640);
          ctx.drawImage(image, 64, 64, 512, 512);
          if (stream.active) requestAnimationFrame(draw);
        };
        draw();
        return stream;
      };
    }
    return true;
  };

  if (!install()) {
    // Capacitor's native bridge object may appear slightly after document start.
    const timer = setInterval(() => {
      if (install()) {
        clearInterval(timer);
      }
    }, 25);
    state.waitingForCapacitor = true;
  }
})();
