export const VALID_EXPIRATIONS: Record<string, number | null> = {
  '10m': 600,
  '1h': 3600,
  '6h': 21600,
  '12h': 43200,
  '1d': 86400,
  '3d': 259200,
  '7d': 604800,
  '30d': 2592000,
  'never': null,
};

export const MAX_CONTENT_SIZE = 1048576; // 1 MB = 1048576 bytes
export const SHORT_ID_LENGTH = 8;
export const MAX_ID_RETRIES = 5;
export const ID_PATTERN = /^[a-zA-Z0-9]{8,12}$/;
export const CLEANUP_BATCH_SIZE = 500;
export const VALID_VIEW_LIMITS = new Set<number | null>([null, 1, 5, 10, 25, 50, 100]);
