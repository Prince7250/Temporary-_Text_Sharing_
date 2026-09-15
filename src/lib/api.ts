export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CreatePasteResult {
  id: string;
  expiresAt: string | null;
  maxViews: number | null;
}

export interface FetchPasteResult {
  id: string;
  content: string;
  createdAt: string;
  expiresAt: string | null;
  viewsRemaining: number | null;
}

// Use relative URL for web to avoid CORS entirely.
// Use absolute URL for the Chrome Extension (which bypasses CORS via host_permissions).
const IS_EXTENSION = window.location.protocol === 'chrome-extension:';
const API_BASE = IS_EXTENSION ? (import.meta.env.VITE_EXTENSION_API_BASE_URL || '') : '';

export async function createPaste(
  content: string,
  expiration: string,
  password?: string,
  viewLimit?: number | null
): Promise<CreatePasteResult> {
  const response = await fetch(`${API_BASE}/api/pastes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, expiration, password, viewLimit }),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new ApiError(response.status, data.error || 'Failed to create paste.');
  }

  return data as CreatePasteResult;
}

export async function fetchPaste(id: string): Promise<FetchPasteResult> {
  const response = await fetch(`${API_BASE}/api/pastes/${encodeURIComponent(id)}`);
  const data = await response.json();

  if (!response.ok) {
    throw new ApiError(response.status, data.error || 'Failed to fetch paste.');
  }

  return data as FetchPasteResult;
}

export async function unlockPaste(id: string, password?: string): Promise<FetchPasteResult> {
  const response = await fetch(`${API_BASE}/api/pastes/${encodeURIComponent(id)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  
  const data = await response.json();

  if (!response.ok) {
    throw new ApiError(response.status, data.error || 'Incorrect password.');
  }

  return data as FetchPasteResult;
}
