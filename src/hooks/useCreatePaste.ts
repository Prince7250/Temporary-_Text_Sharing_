import { useState, useCallback } from 'react';
import { createPaste as apiCreatePaste, ApiError } from '../lib/api';

interface CreateResult {
  id: string;
  expiresAt: string | null;
}

export function useCreatePaste() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CreateResult | null>(null);

  const create = useCallback(async (content: string, expiration: string, password?: string) => {
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const data = await apiCreatePaste(content, expiration, password);
      setResult(data);
      return data;
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : 'Network error. Please check your connection and try again.';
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
