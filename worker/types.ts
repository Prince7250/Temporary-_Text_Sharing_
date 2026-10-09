export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  LOAD_TEST_BYPASS_TOKEN?: string;
  HYPERDRIVE?: Hyperdrive;
  APP_ENCRYPTION_KEY?: string;
  ENVIRONMENT?: string;
  DB_SYNC_QUEUE?: Queue<any>;
  DR_ADMIN_TOKEN?: string;
}

export interface PasteRow {
  id: string;
  content: string;
  created_at: number;
  expires_at: number | null;
  password_hash: string | null;
  password_salt: string | null;
  max_views: number | null;
  views_remaining: number | null;
  version?: number;
}

export interface CreatePasteRequest {
  content: string;
  expiration: string;
  password?: string;
  viewLimit?: number | null;
}

export interface UnlockPasteRequest {
  password?: string;
}

export interface CreatePasteResponse {
  id: string;
  expiresAt: string | null;
  maxViews: number | null;
}

export interface GetPasteResponse {
  id: string;
  content: string;
  createdAt: string;
  expiresAt: string | null;
  viewsRemaining: number | null;
}

export interface ApiErrorResponse {
  error: string;
}

export interface SystemState {
  id: number;
  epoch: number;
  primary_db: string;
  status: string;
  updated_at: number;
}

export class EpochMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EpochMismatchError';
  }
}
