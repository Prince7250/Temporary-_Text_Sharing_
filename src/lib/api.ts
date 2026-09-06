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

export async function createPaste(
  content: string,
  expiration: string,
  password?: string,
  viewLimit?: number | null
): Promise<CreatePasteResult> {
  const response = await fetch('/api/pastes', {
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
  const response = await fetch(`/api/pastes/${encodeURIComponent(id)}`);
  const data = await response.json();

  if (!response.ok) {
    throw new ApiError(response.status, data.error || 'Failed to fetch paste.');
  }

  return data as FetchPasteResult;
}

export async function unlockPaste(id: string, password?: string): Promise<FetchPasteResult> {
  const response = await fetch(`/api/pastes/${encodeURIComponent(id)}/unlock`, {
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
