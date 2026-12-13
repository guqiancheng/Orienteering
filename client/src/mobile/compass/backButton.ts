export interface BackButtonListener {
  remove: () => Promise<void>;
}

export interface BackButtonSource {
  addListener(eventName: 'backButton', listenerFunc: () => void): Promise<BackButtonListener>;
}

export interface EscapeKeyTarget {
  addEventListener(type: 'keydown', listener: EscapeKeyHandler): void;
  removeEventListener(type: 'keydown', listener: EscapeKeyHandler): void;
}

interface EscapeKeyHandler {
  (event: { key: string; preventDefault: () => void }): void;
}

/**
 * Android back button and Escape both close the fullscreen compass overlay.
 *
 * The subscription is made once and reads the close callback through
 * `getOnClose` on every press, so the heading re-renders of the parent page
 * never tear the native listener down and re-register it. Returns the cleanup,
 * which also removes a listener whose registration was still in flight.
 */
export function bindOverlayClose(
  source: BackButtonSource,
  target: EscapeKeyTarget | null,
  getOnClose: () => () => void,
): () => void {
  let active = true;
  let handle: BackButtonListener | null = null;
  const close = () => getOnClose()();
  const onKeyDown: EscapeKeyHandler = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  target?.addEventListener('keydown', onKeyDown);
  void Promise.resolve()
    .then(() => source.addListener('backButton', close))
    .then((listener) => {
      if (active) {
        handle = listener;
      } else {
        void listener.remove();
      }
    })
    .catch(() => undefined);

  return () => {
    active = false;
    target?.removeEventListener('keydown', onKeyDown);
    if (handle) {
      void handle.remove();
    }
    handle = null;
  };
}
