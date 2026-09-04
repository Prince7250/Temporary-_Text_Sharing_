export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

export interface PasteRow {
  id: string;
  content: string;
  created_at: number;
  expires_at: number | null;
  password_hash: string | null;
  password_salt: string | null;
}

export interface CreatePasteRequest {
  content: string;
  expiration: string;
  password?: string;
}

export interface UnlockPasteRequest {
  password?: string;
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
