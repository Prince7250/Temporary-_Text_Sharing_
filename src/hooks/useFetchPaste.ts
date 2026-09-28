import { useState, useEffect, useCallback } from 'react';
import { fetchPaste as apiFetchPaste, unlockPaste as apiUnlockPaste, ApiError } from '../lib/api';
import { trackEvent } from '../lib/analytics';

interface PasteData {
  id: string;
  content: string;
  createdAt: string;
  expiresAt: string | null;
}

type FetchState =
  | { status: 'loading' }
  | { status: 'success'; paste: PasteData }
  | { status: 'not-found' }
  | { status: 'expired' }
  | { status: 'password-required' }
  | { status: 'error'; message: string };

export function useFetchPaste(id: string) {
  const [state, setState] = useState<FetchState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setState({ status: 'loading' });
      try {
        const paste = await apiFetchPaste(id);
        if (!cancelled) {
          setState({ status: 'success', paste });
          trackEvent('paste_opened');
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError) {
          if (err.status === 404) {
            setState({ status: 'not-found' });
          } else if (err.status === 410) {
            setState({ status: 'expired' });
          } else if (err.status === 401 && err.message === 'PASSWORD_REQUIRED') {
            setState({ status: 'password-required' });
          } else {
            setState({ status: 'error', message: err.message });
          }
        } else {
          setState({
            status: 'error',
            message: 'Network error. Please check your connection.',
          });
        }
      }
    }

    load();
    return () => { cancelled = true; };
  }, [id]);

  const unlock = useCallback(async (password: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const paste = await apiUnlockPaste(id, password);
      setState({ status: 'success', paste });
      trackEvent('password_unlock_success');
      trackEvent('paste_opened');
      return { success: true };
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 410) {
          setState({ status: 'expired' });
          return { success: false, error: 'Paste expired.' };
        }
        return { success: false, error: err.message };
      }
      return { success: false, error: 'Network error.' };
    }
  }, [id]);

  return { state, unlock };
}
