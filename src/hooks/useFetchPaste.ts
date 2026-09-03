import { useState, useEffect } from 'react';
import { fetchPaste as apiFetchPaste, ApiError } from '../lib/api';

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
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError) {
          if (err.status === 404) {
            setState({ status: 'not-found' });
          } else if (err.status === 410) {
            setState({ status: 'expired' });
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

  return state;
}
