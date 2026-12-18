import type { PasteRow, SystemState } from '../types';

export interface DatabaseAdapter {
  /**
   * Inserts a new paste. Returns true if inserted, false if a conflict occurred.
   */
  insertPaste(paste: PasteRow, expectedEpoch: number): Promise<boolean>;

  /**
   * Reads a paste by ID without modifying it.
   */
  getPaste(id: string): Promise<PasteRow | null>;

  /**
   * Unconditionally deletes a paste by ID.
   */
  deletePaste(id: string, expectedEpoch: number): Promise<void>;

  /**
   * Atomically decrements view limit for getPaste (must have no password).
   */
  decrementViewLimitGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null>;

  /**
   * Atomically deletes and returns the paste for getPaste when views = 1 (must have no password).
   */
  deleteAndReturnGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null>;

  /**
   * Atomically decrements view limit for unlockPaste.
   */
  decrementViewLimitUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null>;

  /**
   * Atomically deletes and returns the paste for unlockPaste when views = 1.
   */
  deleteAndReturnUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null>;

  /**
   * Deletes expired pastes up to batchSize. Returns number of rows deleted.
   */
  cleanupExpired(now: number, batchSize: number, expectedEpoch: number): Promise<string[]>;

  /**
   * Fetches a batch of pastes strictly ordered by ID for keyset pagination.
   */
  getPastesBatch(lastId: string, limit: number): Promise<PasteRow[]>;

  /**
   * Fetches specific pastes by their IDs.
   */
  getPastesByIds(ids: string[]): Promise<PasteRow[]>;

  /**
   * Phase 4A: Returns the current authority state of this database.
   */
  getAuthorityState(): Promise<SystemState | null>;

  /**
   * Phase 4A: Atomically advances the epoch if and only if expectedEpoch matches current.
   */
  advanceEpoch(expectedEpoch: number, newPrimary: string, newStatus: string): Promise<SystemState | null>;

  /**
   * Phase 4D: Reverse Synchronization Upsert (D1 -> PG).
   */
  syncForceUpsert?(paste: PasteRow, expectedEpoch: number): Promise<void>;

  /**
   * Phase 4D: Reverse Synchronization Delete (D1 -> PG).
   */
  syncDeletePaste?(id: string, deletedAt: number, expectedEpoch: number): Promise<void>;

  /**
   * Phase 4D: Fetch tombstones for synchronization.
   */
  getTombstonesBatch?(lastId: string, limit: number): Promise<{id: string, deleted_at: number, epoch: number | null}[]>;
  updateOutboxStatus?(sequenceId: number, status: string, lease?: { lockedAt: number; retryCount: number }): Promise<void>;
  acquireOutboxLeases?(now: number, leaseExpirySeconds: number, limit: number): Promise<any[]>;
}
