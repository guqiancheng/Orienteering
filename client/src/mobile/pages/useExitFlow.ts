import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useStore } from 'zustand';
import {
  ExitCleanupError,
  EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
  getRaceStore,
  type ExitNavigator,
  type RaceStoreHandle,
} from '../race';
import {
  buildExitConfirmCopy,
  exitCurrentRunFromPage,
  isOnlineNow,
  type ExitConfirmCopy,
  type ExitScene,
} from './exitFlow';
import type { PlayerSession } from './JoinPage';

export interface UseExitFlowOptions {
  session?: PlayerSession | null;
  handle?: RaceStoreHandle;
  scene: ExitScene;
  /** Pass null to skip navigation after cleanup (e.g. takeover pre-clean). */
  navigate?: ExitNavigator | null;
  isOnline?: () => boolean;
}

export interface ExitFlowController {
  state: ReturnType<RaceStoreHandle['store']['getState']>;
  copy: ExitConfirmCopy;
  open: boolean;
  setOpen: (open: boolean) => void;
  openDialog: () => void;
  busy: boolean;
  error: string | null;
  resetKey: number;
  confirm: () => Promise<void>;
  retry: () => void;
}

/**
 * Shared page wiring for every exit entry. The HoldButton instance is unlocked
 * through `resetKey` after a failed cleanup; the inline retry button calls the
 * same unified cleanup without leaving a locked hold control behind.
 */
export function useExitFlow({
  session,
  handle: handleOption,
  scene,
  navigate: navigateOption,
  isOnline = isOnlineNow,
}: UseExitFlowOptions): ExitFlowController {
  const routerNavigate = useNavigate();
  const handle = handleOption ?? getRaceStore();
  const state = useStore(handle.store);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const sessionAppliedRef = useRef(false);

  const online = isOnline();
  const copy = buildExitConfirmCopy(state, scene, {
    identity: {
      playerName: session?.playerName ?? state.run?.playerName,
      bib: session?.bib ?? state.run?.bib,
    },
    online,
  });

  const confirm = useCallback(async () => {
    setBusy(true);
    setError(null);
    const sessionToApply = sessionAppliedRef.current ? null : session;
    sessionAppliedRef.current = true;
    try {
      await exitCurrentRunFromPage({
        session: sessionToApply,
        handle,
        isOnline,
        navigate:
          navigateOption === undefined
            ? (to, options) => routerNavigate(to, { replace: options.replace })
            : navigateOption,
      });
      setOpen(false);
    } catch (caught) {
      setOpen(false);
      setError(
        caught instanceof ExitCleanupError
          ? caught.message
          : EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
      );
      setResetKey((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }, [handle, isOnline, navigateOption, routerNavigate, session]);

  const openDialog = useCallback(() => {
    setError(null);
    setOpen(true);
  }, []);

  const retry = useCallback(() => {
    void confirm();
  }, [confirm]);

  return {
    state,
    copy,
    open,
    setOpen,
    openDialog,
    busy,
    error,
    resetKey,
    confirm,
    retry,
  };
}
