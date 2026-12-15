import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { WEB_ROUTES } from '../routes';
import { clearAdminToken, describeApiError, isUnauthorized } from './adminApi';

/**
 * Turns a failed admin request into page text.  An expired or rejected bearer
 * drops the stored token and returns to the login page instead.
 */
export function useAdminFailure(): (error: unknown) => string {
  const navigate = useNavigate();
  return useCallback(
    (error: unknown) => {
      if (isUnauthorized(error)) {
        clearAdminToken();
        navigate(WEB_ROUTES.LOGIN, { replace: true });
        return '';
      }
      return describeApiError(error);
    },
    [navigate],
  );
}
