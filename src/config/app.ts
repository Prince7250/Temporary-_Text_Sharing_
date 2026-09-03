export const APP_CONFIG = {
  name: 'PasteDrop',
  tagline: 'Simple Temporary Text Sharing',
  description: 'Share text instantly with a simple temporary link. No signup required.',
  maxContentSize: 1_000_000, // 1 MB
  shortIdLength: 8,
} as const;

export const EXPIRATION_OPTIONS = [
  { value: '10m', label: '10 minutes', seconds: 600 },
  { value: '1h', label: '1 hour', seconds: 3600 },
  { value: '6h', label: '6 hours', seconds: 21600 },
  { value: '12h', label: '12 hours', seconds: 43200 },
  { value: '1d', label: '1 day', seconds: 86400 },
  { value: '3d', label: '3 days', seconds: 259200 },
  { value: '7d', label: '7 days', seconds: 604800 },
  { value: '30d', label: '30 days', seconds: 2592000 },
  { value: 'never', label: 'Never', seconds: null },
] as const;

export const DEFAULT_EXPIRATION = '1d';

export type ExpirationValue = (typeof EXPIRATION_OPTIONS)[number]['value'];
