import type { ExpirationValue, ViewLimitValue } from '../config/app';

export interface CreatorState {
  id: string;
  content: string;
  expiration: ExpirationValue;
  expiresAt: string | null;
  isProtected: boolean;
  viewLimit: ViewLimitValue;
}

let state: CreatorState | null = null;

export const creatorStore = {
  get: () => state,
  set: (newState: CreatorState | null) => {
    state = newState;
  }
};
