export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

export interface PasteRow {
  id: string;
  content: string;
  created_at: number;
  expires_at: number | null;
}

export interface CreatePasteRequest {
  content: string;
  expiration: string;
}

export interface CreatePasteResponse {
  id: string;
  expiresAt: string | null;
}

export interface GetPasteResponse {
  id: string;
  content: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface ApiErrorResponse {
  error: string;
}
