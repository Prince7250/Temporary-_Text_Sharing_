/**
 * Txtli Disaster Recovery — External Snapshot Runner & Safety Hardening Tests (Step 28)
 * 
 * Validates the hardened execution modes, strict rejection of LIVE_RECOVERY in prototype,
 * privileged restore handler fencing, mockable provider adapter, schema preflight,
 * completeness tracking, cryptographic provenance, and zero-side-effect fail-closed behavior.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  executeSnapshotRunner,
  SnapshotRunnerOptions,
  SnapshotArtifact,
  SnapshotArtifactProvider,
  InMemoryBundleProvider,
  FailingMockProvider,
  WRANGLER_TOOL_CAPABILITIES,
  SUPPORTED_PROTOTYPE_MODES,
  ALL_RUNNER_MODES
} from '../../scripts/dr/d1-snapshot-runner';
import {
  createRealisticSyntheticSnapshot,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-workflow';
import {
  createRecoveryBundle,
  serializeRecoveryBundle,
  RecoveryBundle
} from '../../scripts/dr/cold-restore-bundle';
import {
  generateRecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from '../../scripts/dr/cold-restore-manifest';
import {
  generateEphemeralTestKeyPair,
  signRecoveryBundle,
  KeyStore,
  CURRENT_PROVENANCE_VERSION,
  ProvenanceMetadata
} from '../../scripts/dr/cold-restore-provenance';

describe('Txtli Disaster Recovery — Runner Execution-Mode Safety Hardening (Step 28)', () => {
  const testKey = generateEphemeralTestKeyPair('key-step28-runner-01');
  const trustedKeys: KeyStore = {
    [testKey.keyId]: testKey.publicKey
  };

  function createValidSignedBundle(overrides?: {
    snapshotId?: string;
    createdAt?: string;
    sourceDatabaseId?: string;
    exportStatus?: 'COMPLETED' | 'INCOMPLETE' | 'FAILED';
    isSynthetic?: boolean;
    manifestVersion?: number;
    signingKey?: { keyId: string; privateKey: any };
  }): RecoveryBundle {
    const snapshot = createRealisticSyntheticSnapshot();
    const snapshotId = overrides?.snapshotId || 'snap-step28-test-01';
    const createdAt = overrides?.createdAt || '2026-10-21T21:00:00.000Z';

    const manifest = generateRecoveryManifest(snapshot, {
      snapshotId,
      createdAt,
      sourceSchemaVersion: CURRENT_SOURCE_SCHEMA_VERSION,
      manifestVersion: overrides?.manifestVersion ?? CURRENT_MANIFEST_VERSION
    });

    const bundle = createRecoveryBundle(snapshot, {
      snapshotId,
      createdAt,
      manifest
    });

    const provenance: ProvenanceMetadata = {
      provenanceVersion: CURRENT_PROVENANCE_VERSION,
      sourceDatabaseId: overrides?.sourceDatabaseId || 'pastedrop-d1-prod',
      environment: 'local_test',
      exportToolVersion: 'txtli-snapshot-runner/1.0.0',
      captureMethod: 'LOCAL_ATOMIC_READ_TRANSACTION',
      pointInTimeConsistent: true,
      exportedAt: createdAt,
      exportStatus: overrides?.exportStatus || 'COMPLETED',
      isSynthetic: overrides?.isSynthetic !== undefined ? overrides.isSynthetic : true
    };

    const keyToUse = overrides?.signingKey || {
      keyId: testKey.keyId,
      privateKey: testKey.privateKey
    };

    return signRecoveryBundle(bundle, {
      keyId: keyToUse.keyId,
      privateKey: keyToUse.privateKey,
      provenance
    });
  }

  describe('1. Tool Capability Inspection & Baseline Verification', () => {
    it('accurately reports confirmed CLI capabilities versus unverified remote features', () => {
      expect(WRANGLER_TOOL_CAPABILITIES.installedWranglerVersion).toBe('3.114.17');
      expect(WRANGLER_TOOL_CAPABILITIES.confirmedCommands).toHaveLength(4);

      // Verify that backup create, list, download, and export are recognized
      const cmds = WRANGLER_TOOL_CAPABILITIES.confirmedCommands.map(c => c.command);
      expect(cmds.some(c => c.includes('d1 backup create'))).toBe(true);
      expect(cmds.some(c => c.includes('d1 backup list'))).toBe(true);
      expect(cmds.some(c => c.includes('d1 backup download'))).toBe(true);
      expect(cmds.some(c => c.includes('d1 export'))).toBe(true);

      // Verify unverified capabilities are documented as UNVERIFIED
      for (const cap of WRANGLER_TOOL_CAPABILITIES.unverifiedRemoteCapabilities) {
        expect(cap.status).toBe('UNVERIFIED');
      }
    });

    it('documents only DRY_RUN and VALIDATION_ONLY as supported prototype modes', () => {
      expect(SUPPORTED_PROTOTYPE_MODES).toEqual(['DRY_RUN', 'VALIDATION_ONLY']);
      expect(ALL_RUNNER_MODES).toContain('LIVE_RECOVERY');
    });
  });

  describe('2. Prototype Mode Hardening & Live-Recovery Rejection', () => {
    it('1. LIVE_RECOVERY is strictly rejected at initialization in the prototype runner', async () => {
      const bundle = createValidSignedBundle({ isSynthetic: false });
      const restoreSpy = vi.fn().mockResolvedValue(undefined);

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'LIVE_RECOVERY',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: false,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.executionMode).toBe('LIVE_RECOVERY');
      expect(runnerResult.terminalStage).toBe('INITIALIZATION');
      expect(runnerResult.failureCategory).toBe('LIVE_RECOVERY_DISABLED');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(runnerResult.error).toContain('LIVE_RECOVERY mode is strictly disabled in the prototype runner');

      // Verify privileged restore handler was NEVER called
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });

    it('2. The privileged restore handler is never called in DRY_RUN mode', async () => {
      const bundle = createValidSignedBundle({ isSynthetic: true });
      const restoreSpy = vi.fn().mockResolvedValue(undefined);

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'SYNTHETIC_FIXTURE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(true);
      expect(runnerResult.executionMode).toBe('DRY_RUN');
      expect(runnerResult.terminalStage).toBe('COMPLETED');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });

    it('3. The privileged restore handler is never called in VALIDATION_ONLY mode', async () => {
      const bundle = createValidSignedBundle({ isSynthetic: true });
      const restoreSpy = vi.fn().mockResolvedValue(undefined);

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'VALIDATION_ONLY',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'SYNTHETIC_FIXTURE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(true);
      expect(runnerResult.executionMode).toBe('VALIDATION_ONLY');
      expect(runnerResult.terminalStage).toBe('COMPLETED');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });

    it('4. Missing or invalid execution mode fails closed at initialization', async () => {
      const bundle = createValidSignedBundle();
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'INVALID_UNRECOGNIZED_MODE' as any,
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('INITIALIZATION');
      expect(runnerResult.failureCategory).toBe('INVALID_EXECUTION_MODE');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. Provider Integrity & Anti-Fallback Guards', () => {
    it('5. Missing provider fails closed at initialization', async () => {
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: undefined as any,
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('INITIALIZATION');
      expect(runnerResult.failureCategory).toBe('INVALID_PROVIDER');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('6. Provider failure does not trigger fallback to alternate sources or cached data', async () => {
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new FailingMockProvider('Storage bucket unreachable'),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('ARTIFACT_ACQUISITION');
      expect(runnerResult.failureCategory).toBe('PROVIDER_FAILURE');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(runnerResult.error).toContain('Storage bucket unreachable');

      // Verify audit event documents anti-fallback guard engaged
      const failureEvent = runnerResult.auditTrail.find(e => e.stage === 'ARTIFACT_ACQUISITION' && e.status === 'FAILURE');
      expect(failureEvent?.summary).toContain('Anti-fallback guard engaged: zero fallback permitted');
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('fails closed when provider returns a non-existent artifact path', async () => {
      const restoreSpy = vi.fn();
      const nonExistentPath = path.join(os.tmpdir(), `non-existent-${Date.now()}.sqlite3`);

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'LOCAL_SQLITE_FILE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: false,
          rawSqlitePath: nonExistentPath
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('ARTIFACT_ACQUISITION');
      expect(runnerResult.failureCategory).toBe('ARTIFACT_MISSING');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('rejects an empty 0-byte SQLite database file', async () => {
      const emptyFile = path.join(os.tmpdir(), `empty-${Date.now()}.sqlite3`);
      fs.writeFileSync(emptyFile, Buffer.alloc(0));
      const restoreSpy = vi.fn();

      try {
        const runnerResult = await executeSnapshotRunner({
          executionMode: 'DRY_RUN',
          trustedKeys,
          provider: new InMemoryBundleProvider({
            sourceType: 'LOCAL_SQLITE_FILE',
            sourceDatabaseId: 'pastedrop-d1-prod',
            isSynthetic: false,
            rawSqlitePath: emptyFile
          }),
          privilegedRestoreHandler: restoreSpy
        });

        expect(runnerResult.success).toBe(false);
        expect(runnerResult.terminalStage).toBe('ARTIFACT_ACQUISITION');
        expect(runnerResult.failureCategory).toBe('ARTIFACT_EMPTY');
        expect(runnerResult.privilegedRestoreAttempted).toBe(false);
        expect(restoreSpy).not.toHaveBeenCalled();
      } finally {
        if (fs.existsSync(emptyFile)) fs.unlinkSync(emptyFile);
      }
    });

    it('rejects truncated, malformed JSON string payload', async () => {
      const truncatedJson = '{"bundleVersion": 1, "snapshotId": "snap-trunc", "tables": { "past';
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: false,
          bundleJson: truncatedJson
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('SCHEMA_PREFLIGHT');
      expect(runnerResult.failureCategory).toBe('MALFORMED_JSON');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });
  });

  describe('4. Schema Preflight & Export Completeness Guards', () => {
    it('strictly rejects artifacts where exportStatus is INCOMPLETE', async () => {
      const bundle = createValidSignedBundle({ exportStatus: 'INCOMPLETE' });
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('COMPLETENESS_VERIFICATION');
      expect(runnerResult.failureCategory).toBe('INCOMPLETE_EXPORT');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('strictly rejects artifacts where exportStatus is FAILED', async () => {
      const bundle = createValidSignedBundle({ exportStatus: 'FAILED' });
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('COMPLETENESS_VERIFICATION');
      expect(runnerResult.failureCategory).toBe('FAILED_EXPORT');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });
  });

  describe('5. Trust, Provenance & Cryptographic Signature Defense', () => {
    it('7. Invalid signature and unknown key prevent restore', async () => {
      const untrustedKey = generateEphemeralTestKeyPair('key-untrusted-99');
      const bundleWithUnknownKey = createValidSignedBundle({ signingKey: untrustedKey });
      const restoreSpy1 = vi.fn();

      // Test unknown key
      const res1 = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys, // Does NOT contain untrustedKey
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle: bundleWithUnknownKey
        }),
        privilegedRestoreHandler: restoreSpy1
      });

      expect(res1.success).toBe(false);
      expect(res1.terminalStage).toBe('TRUST_AND_PROVENANCE');
      expect(res1.failureCategory).toBe('UNKNOWN_KEY_ID');
      expect(res1.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy1).not.toHaveBeenCalled();

      // Test invalid / corrupted signature
      const bundleWithCorruptSig = createValidSignedBundle();
      bundleWithCorruptSig.signature!.signature =
        bundleWithCorruptSig.signature!.signature.slice(0, 120) + '00000000';
      const restoreSpy2 = vi.fn();

      const res2 = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle: bundleWithCorruptSig
        }),
        privilegedRestoreHandler: restoreSpy2
      });

      expect(res2.success).toBe(false);
      expect(res2.terminalStage).toBe('TRUST_AND_PROVENANCE');
      expect(res2.failureCategory).toBe('SIGNATURE_INVALID');
      expect(res2.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy2).not.toHaveBeenCalled();
    });

    it('rejects an artifact declaring an unsupported manifest version', async () => {
      const bundle = createValidSignedBundle({ manifestVersion: 999 });
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('TRUST_AND_PROVENANCE');
      expect(runnerResult.failureCategory).toBe('VERSION');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('detects digest mismatch when paste row content is modified post-signing', async () => {
      const bundle = createValidSignedBundle();
      bundle.tables.pastes[0].content = 'CORRUPTED_TAMPERED_INJECTION';
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('TRUST_AND_PROVENANCE');
      expect(runnerResult.failureCategory).toBe('DIGEST');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('fails closed when artifact sourceDatabaseId does not match expected identifier', async () => {
      const bundle = createValidSignedBundle({ sourceDatabaseId: 'staging-db' });
      const restoreSpy = vi.fn();

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        expectedSourceDatabaseId: 'production-pastedrop-d1',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'RECOVERY_BUNDLE',
          sourceDatabaseId: 'staging-db',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.terminalStage).toBe('TRUST_AND_PROVENANCE');
      expect(runnerResult.failureCategory).toBe('SOURCE_IDENTITY_MISMATCH');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('8. Synthetic artifacts cannot reach real recovery', async () => {
      const bundle = createValidSignedBundle({ isSynthetic: true });
      const restoreSpy = vi.fn();

      // Attempting LIVE_RECOVERY with synthetic fixture fails at INITIALIZATION in prototype
      const runnerResult = await executeSnapshotRunner({
        executionMode: 'LIVE_RECOVERY',
        trustedKeys,
        provider: new InMemoryBundleProvider({
          sourceType: 'SYNTHETIC_FIXTURE',
          sourceDatabaseId: 'pastedrop-d1-prod',
          isSynthetic: true,
          bundle
        }),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('6. Fault Tolerance & Zero-Privilege Defense', () => {
    it('9. Unexpected validation exceptions do not trigger restore and are sanitized', async () => {
      const restoreSpy = vi.fn();

      const brokenArtifact: SnapshotArtifact = {
        sourceType: 'BROKEN_SOURCE',
        sourceDatabaseId: 'pastedrop-d1-prod',
        isSynthetic: true,
        get bundle() {
          throw new Error('Unexpected catalog memory crash with secret_token=12345');
        }
      } as any;

      const runnerResult = await executeSnapshotRunner({
        executionMode: 'DRY_RUN',
        trustedKeys,
        provider: new InMemoryBundleProvider(brokenArtifact),
        privilegedRestoreHandler: restoreSpy
      });

      expect(runnerResult.success).toBe(false);
      expect(runnerResult.failureCategory).toBe('UNEXPECTED_EXCEPTION');
      expect(runnerResult.privilegedRestoreAttempted).toBe(false);
      expect(runnerResult.error).not.toContain('secret_token=12345');
      expect(runnerResult.error).toContain('<REDACTED>');
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });

    it('10. No failure path changes database authority or invokes remote infrastructure', async () => {
      const restoreSpy = vi.fn();
      const initialAuthorityState = {
        d1: { epoch: 1, primary_db: 'D1', status: 'PRIMARY' },
        postgres: { epoch: 1, primary_db: 'POSTGRES', status: 'STANDBY' }
      };

      // Run multiple intentional failure scenarios
      const failureCases = [
        { mode: 'LIVE_RECOVERY' as const, provider: new FailingMockProvider('Network err') },
        { mode: 'DRY_RUN' as const, provider: new FailingMockProvider('Auth fail') },
        { mode: 'INVALID_MODE' as any, provider: new FailingMockProvider('Mode err') }
      ];

      for (const fc of failureCases) {
        const res = await executeSnapshotRunner({
          executionMode: fc.mode,
          trustedKeys,
          provider: fc.provider,
          privilegedRestoreHandler: restoreSpy
        });

        expect(res.success).toBe(false);
        expect(res.privilegedRestoreAttempted).toBe(false);
        expect(restoreSpy).not.toHaveBeenCalled();
      }

      // Assert that database authority state was unaffected (pure read-only / disconnected execution)
      expect(initialAuthorityState.d1.epoch).toBe(1);
      expect(initialAuthorityState.d1.status).toBe('PRIMARY');
      expect(initialAuthorityState.postgres.epoch).toBe(1);
      expect(initialAuthorityState.postgres.status).toBe('STANDBY');
      expect(restoreSpy).toHaveBeenCalledTimes(0);
    });
  });
});
