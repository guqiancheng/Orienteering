import { useEffect, useState } from 'react';
import {
  classifyAdminSession,
  loadAdminSession,
  type AdminSession,
} from './session';

export type AdminSessionState =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'ready'; session: AdminSession; expired: boolean };

export interface UseAdminSessionOptions {
  /**
   * The offline survey page keeps working with an expired token (local data is
   * still editable, upload is gated separately). Every online admin page keeps
   * the historical behaviour and treats expiry as missing.
   */
  allowExpired?: boolean;
}

/**
 * Reads the on-device event admin session. Nothing is deleted here: an expired
 * session is the operator's only offline identity for local survey collections,
 * and only an explicit logout clears it.
 */
export function useAdminSession(
  eventId: number | null,
  options: UseAdminSessionOptions = {},
): AdminSessionState {
  const { allowExpired = false } = options;
  const [state, setState] = useState<AdminSessionState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    if (eventId === null) {
      setState({ status: 'missing' });
      return;
    }
    setState({ status: 'loading' });
    void loadAdminSession().then((session) => {
      if (cancelled) return;
      const status = classifyAdminSession(session, eventId);
      if (status === 'ready' && session) {
        setState({ status: 'ready', session, expired: false });
        return;
      }
      if (status === 'expired' && allowExpired && session) {
        setState({ status: 'ready', session, expired: true });
        return;
      }
      setState({ status: 'missing' });
    });
    return () => {
      cancelled = true;
    };
  }, [eventId, allowExpired]);

  return state;
}
