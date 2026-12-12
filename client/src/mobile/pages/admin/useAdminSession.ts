import { useEffect, useState } from 'react';
import {
  clearAdminSession,
  isSessionUsable,
  loadAdminSession,
  type AdminSession,
} from './session';

export type AdminSessionState =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'ready'; session: AdminSession };

/** 读取本机赛事管理员会话；赛事不匹配或已过期时回到 PIN 登录。 */
export function useAdminSession(eventId: number | null): AdminSessionState {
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
      if (!session) {
        setState({ status: 'missing' });
        return;
      }
      if (!isSessionUsable(session)) {
        void clearAdminSession();
        setState({ status: 'missing' });
        return;
      }
      if (session.eventId !== eventId) {
        setState({ status: 'missing' });
        return;
      }
      setState({ status: 'ready', session });
    });
    return () => {
      cancelled = true;
    };
  }, [eventId]);

  return state;
}
