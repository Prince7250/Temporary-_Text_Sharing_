export const APP_CONFIG = {
  name: 'Txtli',
  tagline: 'Simple Temporary Text Sharing',
  description: 'Share text instantly with a simple temporary link. No signup required.',
  maxContentSize: 1048576, // 1 MB = 1,048,576 bytes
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

export const DEFAULT_EXPIRATION = '1h';

export type ExpirationValue = (typeof EXPIRATION_OPTIONS)[number]['value'];

export const VIEW_LIMIT_OPTIONS = [
  { value: null, label: 'Unlimited' },
  { value: 1, label: 'Burn after reading (1)' },
  { value: 5, label: '5 views' },
  { value: 10, label: '10 views' },
  { value: 25, label: '25 views' },
  { value: 50, label: '50 views' },
  { value: 100, label: '100 views' },
] as const;

export const DEFAULT_VIEW_LIMIT = null;

export type ViewLimitValue = (typeof VIEW_LIMIT_OPTIONS)[number]['value'];
