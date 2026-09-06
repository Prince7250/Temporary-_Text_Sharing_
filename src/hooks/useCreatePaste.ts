import { useState, useCallback } from 'react';
import { createPaste as apiCreatePaste, ApiError } from '../lib/api';

interface CreateResult {
  id: string;
  expiresAt: string | null;
  maxViews: number | null;
}

export function useCreatePaste() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CreateResult | null>(null);

  const create = useCallback(async (content: string, expiration: string, password?: string, viewLimit?: number | null) => {
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const data = await apiCreatePaste(content, expiration, password, viewLimit);
      setResult(data);
      return data;
    } catch (err) {
      let message: string;
      if (err instanceof ApiError) {
        if (err.status === 429) {
          message = 'Too many requests. Please wait a moment and try again.';
        } else if (err.status === 503) {
          message = 'Service temporarily unavailable. Please try again shortly.';
        } else {
          message = err.message;
        }
      } else {
        message = 'Network error. Please check your connection and try again.';
      }
      setError(message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const reset = useCallback(() => {
    setLoading(false);
    setError(null);
    setResult(null);
  }, []);

  return { create, loading, error, result, reset };
}
