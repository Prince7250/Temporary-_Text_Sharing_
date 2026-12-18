import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  executeHardenedRecoveryWorkflow,
  RecoveryExecutionRequest
} from '../../scripts/dr/recovery-execution-contract';
import {
  provisionRoleSeparatedDatabase,
  RoleSeparatedDatabase
} from '../../scripts/dr/role-separation-fixture';
import {
  createRecoveryBundle,
  RecoveryBundle
} from '../../scripts/dr/cold-restore-bundle';
import {
  createRealisticSyntheticSnapshot,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-workflow';
import {
  generateEphemeralTestKeyPair,
  signRecoveryBundle,
  KeyStore
} from '../../scripts/dr/cold-restore-provenance';
import { sanitizeDiagnostic } from '../../scripts/dr/cold-restore-preflight';

describe('Txtli Disaster Recovery — Recovery Execution Contract & Authorization Hardening (Step 22)', () => {
  let pg: PGlite;
  let fixture: RoleSeparatedDatabase;
  let keyStore: KeyStore;
  let keyPair: ReturnType<typeof generateEphemeralTestKeyPair>;
  let signedBundle: RecoveryBundle;
  const KEY_ID = 'test-ed25519-key-01';
  const VALID_TOKEN = 'txtli_dr_secure_token_xyz123';

  beforeEach(async () => {
    pg = new PGlite();
    fixture = await provisionRoleSeparatedDatabase(pg);

    // Setup cryptographic keys
    keyPair = generateEphemeralTestKeyPair(KEY_ID);
    keyStore = {
      [keyPair.keyId]: keyPair.publicKey
    };

    // Create synthetic snapshot and signed bundle
    const snapshot: RawSqliteSnapshot = {
      pastes: [
        {
          id: 'contract_paste_1',
          content: 'Synthetic payload for contract validation',
          created_at: 1700000000,
          expires_at: 1700086400,
          password_hash: null,
          password_salt: null,
          max_views: 10,
          views_remaining: 10,
          version: 1
        }
      ],
      sync_tombstones: [
        {
          id: 'contract_tomb_1',
          deleted_at: 1700000100,
          epoch: 1,
          version: 1
        }
      ],
      system_state: [
        {
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 1700000200
        }
      ]
    };

    const baseBundle = createRecoveryBundle(snapshot, {
      snapshotId: 'test-snapshot-gate-001',
      createdAt: '2026-10-21T12:00:00.000Z'
    });

    signedBundle = signRecoveryBundle(baseBundle, {
      keyId: keyPair.keyId,
      privateKey: keyPair.privateKey,
      provenance: {
        provenanceVersion: 1,
        sourceDatabaseId: 'pastedrop-test',
        environment: 'local_test',
        exportToolVersion: 'txtli-dr-export/1.0.0',
        captureMethod: 'LOCAL_ATOMIC_READ_TRANSACTION',
        pointInTimeConsistent: true,
        exportedAt: '2026-10-21T12:00:00.000Z'
      }
    });
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  function createValidRequest(overrides?: Partial<RecoveryExecutionRequest>): RecoveryExecutionRequest {
    return {
      bundle: signedBundle,
      target: {
        targetDatabaseId: 'pastedrop-standby',
        targetEnvironment: 'local_test',
        targetMode: 'RECOVERY_TARGET'
      },
      authorization: {
        authorizationToken: VALID_TOKEN,
        operatorId: 'operator-dr-lead-01',
        authorizationReference: 'INC-2026-DR-GATE-0'
      },
      recoveryClient: fixture.recoveryClient,
      keyStore,
      options: {
        expectedAdminToken: VALID_TOKEN,
        requireSignature: true
      },
      ...overrides
    };
  }

  // ===========================================================================
  // 1. Gate Ordering & Prerequisites Verification
  // ===========================================================================
  describe('1. Gate 1: Bundle Integrity & Cryptographic Signature', () => {
    it('1. Fails closed and blocks recovery if bundle signature is invalid or tampered', async () => {
      // Corrupt signature
      const tamperedBundle = JSON.parse(JSON.stringify(signedBundle));
      tamperedBundle.signature.signature = '00'.repeat(64); // Tampered 64-byte signature

      const request = createValidRequest({ bundle: tamperedBundle });
      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('SIGNATURE_VERIFICATION');
      expect(result.error).toContain('Gate 1 (Signature Verification) Failed');

      const sigEvent = result.auditEvents.find(e => e.stage === 'SIGNATURE_AUTHENTICATED');
      expect(sigEvent?.status).toBe('FAILURE');

      // Verify database was untouched (no preflight, no restore)
      const preflightEvent = result.auditEvents.find(e => e.stage === 'TARGET_PREFLIGHT_COMPLETED');
      expect(preflightEvent).toBeUndefined();
    });

    it('2. Fails closed if bundle signature was signed by an unknown key', async () => {
      const otherPair = generateEphemeralTestKeyPair('unknown-rogue-key');
      if (!signedBundle.provenance) throw new Error('Signed test bundle lacks provenance');
      const unknownKeyBundle = signRecoveryBundle(signedBundle, {
        keyId: otherPair.keyId,
        privateKey: otherPair.privateKey,
        provenance: signedBundle.provenance
      });

      const request = createValidRequest({ bundle: unknownKeyBundle });
      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('SIGNATURE_VERIFICATION');
      expect(result.error).toContain('Signing keyId "unknown-rogue-key"');
    });
  });

  describe('2. Gate 2: Target & Mode Identification', () => {
    it('3. Rejects operation if target mode is not explicitly RECOVERY_TARGET', async () => {
      const request = createValidRequest({
        target: {
          targetDatabaseId: 'pastedrop-standby',
          targetEnvironment: 'local_test',
          targetMode: 'STANDBY_APPLICATION' as any // Invalid mode for restore
        }
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('TARGET_MODE_VERIFICATION');
      expect(result.error).toContain('Target mode must be explicitly "RECOVERY_TARGET"');

      // Verify no database connection or preflight attempted
      const connEvent = result.auditEvents.find(e => e.stage === 'CONNECTION_VALIDATED');
      expect(connEvent).toBeUndefined();
    });
  });

  describe('3. Gate 3: Recovery Authorization Gate', () => {
    it('4. Rejects operation if authorization token is missing', async () => {
      const request = createValidRequest({
        authorization: {
          operatorId: 'operator-01'
          // authorizationToken missing
        }
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('AUTHORIZATION');
      expect(result.error).toContain('Invalid or missing recovery authorization token');

      const authEvent = result.auditEvents.find(e => e.stage === 'AUTHORIZATION_EVALUATED');
      expect(authEvent?.status).toBe('FAILURE');
    });

    it('5. Rejects operation if authorization token does not match expected secret', async () => {
      const request = createValidRequest({
        authorization: {
          authorizationToken: 'wrong_secret_token_123',
          operatorId: 'unauthorized-user'
        }
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('AUTHORIZATION');
      expect(result.error).toContain('Invalid or missing recovery authorization token');
    });
  });

  describe('4. Gate 4: Recovery Database Connection & Anti-Fallback Guard', () => {
    it('6. Fails closed with CONNECTION_VALIDATION error when recoveryClient is omitted', async () => {
      // Simulate ambient environment variables that an insecure system might fall back to
      const originalDbUrl = process.env.DATABASE_URL;
      const originalHd = process.env.HYPERDRIVE_CONNECTION_STRING;
      process.env.DATABASE_URL = 'postgresql://insecure_fallback_user@localhost/app';
      process.env.HYPERDRIVE_CONNECTION_STRING = 'postgresql://insecure_hyperdrive@localhost/app';

      try {
        const request = createValidRequest({
          recoveryClient: undefined // Missing explicitly supplied client
        });

        const result = await executeHardenedRecoveryWorkflow(request);

        expect(result.success).toBe(false);
        expect(result.terminalGate).toBe('CONNECTION_VALIDATION');
        expect(result.error).toContain('Silent fallback to ambient connection strings');
        expect(result.error).toContain('is strictly prohibited');

        const connEvent = result.auditEvents.find(e => e.stage === 'CONNECTION_VALIDATED');
        expect(connEvent?.status).toBe('FAILURE');
      } finally {
        process.env.DATABASE_URL = originalDbUrl;
        process.env.HYPERDRIVE_CONNECTION_STRING = originalHd;
      }
    });
  });

  describe('5. Gate 5: Target Preflight Gate & Standby Connection Rejection', () => {
    it('7. Rejects normal standby application connection (lacking INSERT) before BEGIN', async () => {
      // Clean system_state for clean restore
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      // Pass standbyClient (txtli_app_standby) instead of recoveryClient
      const request = createValidRequest({
        recoveryClient: fixture.standbyClient
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('TARGET_PREFLIGHT');
      expect(result.error).toContain('Preflight failed closed. Restore transaction aborted before BEGIN');

      // Verify BEGIN was never called
      const txStartEvent = result.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_STARTED');
      expect(txStartEvent).toBeUndefined();

      // Verify database has 0 restored rows
      const pastes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pastes.rows).toHaveLength(0);
    });

    it('8. Blocks recovery before BEGIN when target schema is missing required tables', async () => {
      const emptyPg = new PGlite();
      try {
        const request = createValidRequest({
          recoveryClient: emptyPg // completely empty database
        });

        const result = await executeHardenedRecoveryWorkflow(request);

        expect(result.success).toBe(false);
        expect(result.terminalGate).toBe('TARGET_PREFLIGHT');
        expect(result.preflightResult?.summary.failed).toBeGreaterThan(0);
      } finally {
        await emptyPg.close();
      }
    });
  });

  // ===========================================================================
  // 2. Successful Execution & Rollback Integrity
  // ===========================================================================
  describe('6. Successful End-to-End Recovery', () => {
    it('9. Executes complete recovery cleanly when all 7 gates succeed', async () => {
      // Clear initial system_state row so restore inserts clean snapshot state
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      const request = createValidRequest();
      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(true);
      expect(result.terminalGate).toBe('COMPLETE');
      expect(result.restoredCounts).toEqual({
        pastes: 1,
        sync_tombstones: 1,
        system_state: 1
      });

      // Confirm row was committed
      const pastes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pastes.rows).toHaveLength(1);
      expect(pastes.rows[0].id).toBe('contract_paste_1');

      // Verify sequential audit trail
      const stages = result.auditEvents.map(e => e.stage);
      expect(stages).toEqual([
        'RECOVERY_REQUESTED',
        'BUNDLE_INTEGRITY_VALIDATED',
        'SIGNATURE_AUTHENTICATED',
        'TARGET_MODE_VERIFIED',
        'AUTHORIZATION_EVALUATED',
        'CONNECTION_VALIDATED',
        'TARGET_PREFLIGHT_COMPLETED',
        'RESTORE_TRANSACTION_STARTED',
        'RESTORE_TRANSACTION_COMMITTED',
        'PARITY_VERIFICATION_COMPLETED'
      ]);
    });
  });

  describe('7. Transaction Failure & Atomic Rollback', () => {
    it('10. Rolls back restore transaction on constraint violation leaving zero partial data', async () => {
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      // Pre-seed a row in target database that collides with the bundle paste ID
      await fixture.adminClient.query(`
        INSERT INTO public.pastes (id, content, created_at, max_views, views_remaining, version)
        VALUES ('contract_paste_1', 'pre-existing conflicting paste', 1699999999, 5, 5, 1);
      `);

      // Request restore with the signed bundle containing the same paste ID
      const request = createValidRequest();
      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('RESTORE_TRANSACTION');
      expect(result.error).toContain('Restore transaction failed');

      // Confirm rollback audit event
      const rollbackEvent = result.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_ROLLED_BACK');
      expect(rollbackEvent).toBeDefined();
      expect(rollbackEvent?.status).toBe('FAILURE');

      // Confirm pre-existing row was preserved and no new rows were committed
      const pastes = await fixture.adminClient.query<{ id: string; content: string }>(
        'SELECT id, content FROM public.pastes;'
      );
      expect(pastes.rows).toHaveLength(1);
      expect(pastes.rows[0].content).toBe('pre-existing conflicting paste');
    });
  });

  // ===========================================================================
  // 3. Sanitized Audit Trail & Error Hygiene
  // ===========================================================================
  describe('8. Audit Trail & Diagnostic Sanitization', () => {
    it('11. Redacts sensitive credentials, tokens, and connection strings from audit events and errors', async () => {
      const secretToken = 'SUPER_SECRET_TOKEN_999';
      const request = createValidRequest({
        authorization: {
          authorizationToken: secretToken,
          operatorId: 'operator-audit-test'
        },
        options: {
          expectedAdminToken: 'DIFFERENT_VALID_TOKEN'
        }
      });

      const result = await executeHardenedRecoveryWorkflow(request);
      expect(result.success).toBe(false);

      const serializedEvents = JSON.stringify(result.auditEvents);
      expect(serializedEvents).not.toContain(secretToken);
      expect(result.error).not.toContain(secretToken);

      const secretUri = 'postgresql://admin:super_secret_pg_pass@db.supabase.co:5432/postgres';
      const diagClean = sanitizeDiagnostic(`Failed connection: ${secretUri}`);
      expect(diagClean).not.toContain('super_secret_pg_pass');
      expect(diagClean).toContain('<REDACTED>');
    });
  });

  // ===========================================================================
  // 4. Integrated Failure Scenarios & Safety Hardening (Step 23)
  // ===========================================================================
  describe('9. Post-Commit Parity Representation & Audit Callback Failure (Step 23)', () => {
    it('12. Accurately reports post-commit parity failure in Gate 7 without claiming rollback of committed data', async () => {
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      let committed = false;
      const wrappedClient = {
        query: async <T>(sql: string, params?: unknown[]) => {
          const res = await fixture.recoveryClient.query<T>(sql, params);
          if (sql.trim().toUpperCase() === 'COMMIT' && !committed) {
            committed = true;
            // Induce a parity mismatch immediately after COMMIT
            await fixture.adminClient.query(
              "UPDATE public.pastes SET views_remaining = 0 WHERE id = 'contract_paste_1';"
            );
          }
          return res;
        }
      };

      const request = createValidRequest({
        recoveryClient: wrappedClient
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('PARITY_VERIFICATION');
      expect(result.error).toContain('Gate 7 (Parity Verification) Failed');
      expect(result.error).toContain('Note: Target data was already committed in Gate 6');
      expect(result.restoredCounts).toEqual({
        pastes: 1,
        sync_tombstones: 1,
        system_state: 1
      });

      // Confirm audit events show COMMIT succeeded, followed by PARITY failure, with NO rollback
      const commitEvent = result.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_COMMITTED');
      expect(commitEvent?.status).toBe('SUCCESS');

      const parityEvent = result.auditEvents.find(e => e.stage === 'PARITY_VERIFICATION_COMPLETED');
      expect(parityEvent?.status).toBe('FAILURE');

      const rollbackEvent = result.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_ROLLED_BACK');
      expect(rollbackEvent).toBeUndefined();

      // Verify the row remains in the database with the updated value
      const row = await fixture.adminClient.query<{ id: string; views_remaining: number }>(
        "SELECT id, views_remaining FROM public.pastes WHERE id = 'contract_paste_1';"
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0].views_remaining).toBe(0);
    });

    it('13. Fails closed when an audit callback throws an exception during pre-restore evaluation', async () => {
      const request = createValidRequest({
        options: {
          expectedAdminToken: VALID_TOKEN,
          requireSignature: true,
          onAuditEvent: (event) => {
            if (event.stage === 'BUNDLE_INTEGRITY_VALIDATED') {
              throw new Error('Audit sink failure: disk full on audit partition');
            }
          }
        }
      });

      const result = await executeHardenedRecoveryWorkflow(request);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('BUNDLE_INTEGRITY');
      expect(result.error).toContain('Audit callback failed at stage BUNDLE_INTEGRITY_VALIDATED');

      // Verify no target database preflight or transaction occurred
      const txStartEvent = result.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_STARTED');
      expect(txStartEvent).toBeUndefined();
    });

    it('14. Allows clean retry after correcting pre-restore failure on the same target database', async () => {
      // Clear pastes and system_state for a clean test
      await fixture.adminClient.query('DELETE FROM public.pastes;');
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      // First invocation fails at Gate 3 due to wrong token
      const failedRequest = createValidRequest({
        authorization: {
          authorizationToken: 'wrong_token_initial_try',
          operatorId: 'operator-retry'
        }
      });

      const failResult = await executeHardenedRecoveryWorkflow(failedRequest);
      expect(failResult.success).toBe(false);
      expect(failResult.terminalGate).toBe('AUTHORIZATION');

      // Second invocation with corrected token succeeds cleanly on the same target
      const correctedRequest = createValidRequest();
      const retryResult = await executeHardenedRecoveryWorkflow(correctedRequest);

      expect(retryResult.success).toBe(true);
      expect(retryResult.terminalGate).toBe('COMPLETE');
      expect(retryResult.restoredCounts?.pastes).toBe(1);

      const pasteRes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pasteRes.rows).toHaveLength(1);
    });

    it('15. Re-executing against an already-restored database rolls back with duplicate key error without corrupting data', async () => {
      // Clear system_state for clean initial restore
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      // 1. First execution restores data successfully
      const initialRequest = createValidRequest();
      const initialResult = await executeHardenedRecoveryWorkflow(initialRequest);
      expect(initialResult.success).toBe(true);
      expect(initialResult.terminalGate).toBe('COMPLETE');

      // 2. Second execution with the same bundle hits primary key collision
      const repeatRequest = createValidRequest();
      const duplicateResult = await executeHardenedRecoveryWorkflow(repeatRequest);

      expect(duplicateResult.success).toBe(false);
      expect(duplicateResult.terminalGate).toBe('RESTORE_TRANSACTION');
      expect(duplicateResult.error).toContain('Restore transaction failed');

      // Verify rollback event was emitted
      const rollbackEvent = duplicateResult.auditEvents.find(e => e.stage === 'RESTORE_TRANSACTION_ROLLED_BACK');
      expect(rollbackEvent).toBeDefined();
      expect(rollbackEvent?.status).toBe('FAILURE');

      // Verify existing data from initial restore remains intact and undamaged
      const pasteRes = await fixture.adminClient.query('SELECT id, content FROM public.pastes;');
      expect(pasteRes.rows).toHaveLength(1);
      expect(pasteRes.rows[0].id).toBe('contract_paste_1');
    });

    it('16. Strictly blocks attempts to disable signature verification in non-local environments (staging/production)', async () => {
      const prodBypassRequest = createValidRequest({
        target: {
          targetDatabaseId: 'supabase-prod-replica',
          targetEnvironment: 'production',
          targetMode: 'RECOVERY_TARGET'
        },
        options: {
          requireSignature: false // Prohibited bypass attempt
        }
      });

      const result = await executeHardenedRecoveryWorkflow(prodBypassRequest);

      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('SIGNATURE_VERIFICATION');
      expect(result.error).toContain('Signature verification cannot be disabled in environment "production"');
    });
  });
});
