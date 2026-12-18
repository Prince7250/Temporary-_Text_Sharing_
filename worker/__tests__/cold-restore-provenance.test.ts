import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  generateEphemeralTestKeyPair,
  signRecoveryBundle,
  verifyRecoveryBundleSignature,
  createCanonicalSigningBytes,
  ProvenanceMetadata,
  SignatureEnvelope,
  CURRENT_PROVENANCE_VERSION,
  CURRENT_ENVELOPE_VERSION
} from '../../scripts/dr/cold-restore-provenance';
import {
  createRecoveryBundle,
  validateRecoveryBundle,
  assertValidRecoveryBundle,
  BundleValidationError
} from '../../scripts/dr/cold-restore-bundle';
import {
  generateRecoveryManifest,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-manifest';
import {
  exportConsistentLocalSnapshot
} from '../../scripts/dr/cold-restore-exporter';
import {
  createRealisticSyntheticSnapshot,
  seedSqliteDatabase,
  initializePostgresTargetSchema
} from '../../scripts/dr/cold-restore-workflow';

describe('Txtli Disaster Recovery — Snapshot Provenance & Cryptographic Signatures (Step 18)', () => {
  let keyPairA: ReturnType<typeof generateEphemeralTestKeyPair>;
  let keyPairB: ReturnType<typeof generateEphemeralTestKeyPair>;
  let syntheticSnapshot: RawSqliteSnapshot;
  let testProvenance: ProvenanceMetadata;

  beforeEach(() => {
    keyPairA = generateEphemeralTestKeyPair('key-prod-dr-01');
    keyPairB = generateEphemeralTestKeyPair('key-unauthorized-02');
    syntheticSnapshot = createRealisticSyntheticSnapshot();

    testProvenance = {
      provenanceVersion: CURRENT_PROVENANCE_VERSION,
      sourceDatabaseId: 'pastedrop-db',
      environment: 'production',
      exportToolVersion: 'txtli-dr-export/1.0.0',
      captureMethod: 'LOCAL_ATOMIC_READ_TRANSACTION',
      pointInTimeConsistent: true,
      exportedAt: '2026-10-21T12:00:00.000Z'
    };
  });

  function createSignedTestBundle(overrides?: {
    snapshotId?: string;
    createdAt?: string;
    keyId?: string;
    privateKey?: any;
    provenance?: Partial<ProvenanceMetadata>;
    algorithm?: any;
  }) {
    const snapshotId = overrides?.snapshotId ?? 'd1_snap_1_20261021T120000Z_test1234';
    const createdAt = overrides?.createdAt ?? '2026-10-21T12:00:00.000Z';

    const manifest = generateRecoveryManifest(syntheticSnapshot, {
      snapshotId,
      createdAt
    });

    const bundle = createRecoveryBundle(syntheticSnapshot, {
      snapshotId,
      createdAt,
      manifest
    });

    const provenance: ProvenanceMetadata = {
      ...testProvenance,
      ...overrides?.provenance,
      exportedAt: createdAt
    };

    return signRecoveryBundle(bundle, {
      keyId: overrides?.keyId ?? keyPairA.keyId,
      privateKey: overrides?.privateKey ?? keyPairA.privateKey,
      provenance,
      algorithm: overrides?.algorithm
    });
  }

  describe('1. Valid Signature & Key Verification', () => {
    it('1. Verifies a valid signed bundle using a trusted KeyObject', () => {
      const signedBundle = createSignedTestBundle();

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(true);
      expect(result.keyId).toBe(keyPairA.keyId);
      expect(result.algorithm).toBe('ed25519');
      expect(result.errors).toHaveLength(0);
      expect(result.failures).toHaveLength(0);
    });

    it('2. Verifies a valid signed bundle using a raw 32-byte hex public key', () => {
      const signedBundle = createSignedTestBundle();

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKeyHex
        }
      });

      expect(result.valid).toBe(true);
      expect(result.keyId).toBe(keyPairA.keyId);
    });

    it('3. Successfully integrates signature check with validateRecoveryBundle', () => {
      const signedBundle = createSignedTestBundle();

      const validation = validateRecoveryBundle(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        },
        requireSignature: true
      });

      expect(validation.valid).toBe(true);
      expect(validation.errors).toHaveLength(0);
      expect(validation.bundle).toBeDefined();
    });
  });

  describe('2. Payload Tampering & Integrity Verification', () => {
    it('4. Rejects bundle when paste row content is modified post-signing', () => {
      const signedBundle = createSignedTestBundle();

      // Tamper with paste content
      signedBundle.tables.pastes[0].content = 'MALICIOUS_TAMPERED_CONTENT';

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'DIGEST_MISMATCH' || f.category === 'SIGNATURE_INVALID')).toBe(true);

      // Verify validateRecoveryBundle fails closed
      const bundleValidation = validateRecoveryBundle(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });
      expect(bundleValidation.valid).toBe(false);
    });

    it('5. Rejects bundle when views_remaining in paste row is tampered with', () => {
      const signedBundle = createSignedTestBundle();

      // Tamper with numeric field
      signedBundle.tables.pastes[0].views_remaining = 999999;

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
    });

    it('6. Rejects bundle when an extra paste row is injected post-signing', () => {
      const signedBundle = createSignedTestBundle();

      // Inject extra row
      signedBundle.tables.pastes.push({
        id: 'injected_unauthorized_paste',
        content: 'ghost paste',
        created_at: 12345678,
        version: 1
      });

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
    });
  });

  describe('3. Metadata & Manifest Tampering', () => {
    it('7. Rejects bundle when snapshotId is altered in bundle top-level metadata', () => {
      const signedBundle = createSignedTestBundle();

      // Tamper with top-level snapshotId
      signedBundle.snapshotId = 'd1_snap_1_20261021T120000Z_forged';

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'DIGEST_MISMATCH' || f.category === 'SIGNATURE_INVALID')).toBe(true);
    });

    it('8. Rejects bundle when sourceSchemaVersion is tampered with', () => {
      const signedBundle = createSignedTestBundle();

      // Tamper with schema version
      signedBundle.sourceSchemaVersion = 99;

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
    });

    it('9. Rejects bundle when manifest table digest is tampered with', () => {
      const signedBundle = createSignedTestBundle();

      // Tamper with manifest expected digest
      signedBundle.manifest.tables.pastes.sha256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
    });
  });

  describe('4. Cryptographic Key & Algorithm Defense', () => {
    it('10. Rejects bundle signed by an unauthorized/wrong key pair', () => {
      // Signed with Key B, but verifier trusts Key A
      const signedWithKeyB = createSignedTestBundle({
        keyId: keyPairA.keyId, // Pretend to be Key A
        privateKey: keyPairB.privateKey // Signed with Key B's private key
      });

      const result = verifyRecoveryBundleSignature(signedWithKeyB, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'SIGNATURE_INVALID')).toBe(true);
    });

    it('11. Fails closed when keyId is unknown to the verifier KeyStore', () => {
      const signedBundle = createSignedTestBundle({
        keyId: 'key-unknown-foreign-99'
      });

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'UNKNOWN_KEY_ID')).toBe(true);
    });

    it('12. Fails closed when signature hex is malformed or corrupted', () => {
      const signedBundle = createSignedTestBundle();

      // Corrupt signature hex string
      signedBundle.signature.signature = 'deadbeef'; // Too short

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'MALFORMED_SIGNATURE')).toBe(true);
    });

    it('13. Rejects unsupported signature algorithm (algorithm confusion defense)', () => {
      const signedBundle = createSignedTestBundle();

      // Simulate algorithm downgrade
      (signedBundle.signature as any).algorithm = 'rsa-sha256';

      const result = verifyRecoveryBundleSignature(signedBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'UNSUPPORTED_ALGORITHM')).toBe(true);
    });

    it('14. Fails closed when required signature envelope is missing entirely', () => {
      const unsignedManifest = generateRecoveryManifest(syntheticSnapshot, {
        snapshotId: 'snap-unsigned-1',
        createdAt: '2026-10-21T12:00:00.000Z'
      });
      const unsignedBundle = createRecoveryBundle(syntheticSnapshot, {
        snapshotId: 'snap-unsigned-1',
        createdAt: '2026-10-21T12:00:00.000Z',
        manifest: unsignedManifest
      });

      const result = validateRecoveryBundle(unsignedBundle, {
        requireSignature: true,
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'MISSING_SIGNATURE')).toBe(true);
    });
  });

  describe('5. Provenance Constraints & Environment Isolation', () => {
    it('15. Fails closed on environment mismatch', () => {
      // Bundle created with staging environment
      const stagingBundle = createSignedTestBundle({
        provenance: { environment: 'staging' }
      });

      const result = verifyRecoveryBundleSignature(stagingBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        },
        expectedEnvironment: 'production' // Verifier expects production
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'METADATA_MISMATCH')).toBe(true);
    });

    it('16. Fails closed when pointInTimeConsistent is false and consistency is required', () => {
      // Simulate uncoordinated chunked read from live D1
      const inconsistentBundle = createSignedTestBundle({
        provenance: {
          captureMethod: 'CLOUDFLARE_D1_UNCOORDINATED_SEQUENTIAL_READ',
          pointInTimeConsistent: false
        }
      });

      const result = verifyRecoveryBundleSignature(inconsistentBundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        },
        requirePointInTimeConsistency: true
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'CONSISTENCY_VIOLATION')).toBe(true);
    });

    it('17. Rejects unsupported provenance version', () => {
      const bundle = createSignedTestBundle();
      bundle.provenance.provenanceVersion = 2; // Future version

      const result = verifyRecoveryBundleSignature(bundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        }
      });

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'UNSUPPORTED_VERSION')).toBe(true);
    });
  });

  describe('6. Local Consistent Snapshot Exporter Integration', () => {
    let sqliteDb: DatabaseSync;

    beforeEach(() => {
      sqliteDb = new DatabaseSync(':memory:');
      // Create tables and seed data
      sqliteDb.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      seedSqliteDatabase(sqliteDb as any, syntheticSnapshot);
    });

    afterEach(() => {
      if (sqliteDb) {
        sqliteDb.close();
      }
    });

    it('18. Extracts a consistent local SQLite snapshot and produces a verified signed bundle', () => {
      const exportResult = exportConsistentLocalSnapshot(sqliteDb as any, {
        snapshotId: 'd1_snap_1_20261021T120000Z_export_test',
        createdAt: '2026-10-21T12:00:00.000Z',
        sourceDatabaseId: 'local-test-db',
        environment: 'local_test',
        signingKey: {
          keyId: keyPairA.keyId,
          privateKey: keyPairA.privateKey
        }
      });

      expect(exportResult.success).toBe(true);
      expect(exportResult.isSigned).toBe(true);
      expect(exportResult.provenance.captureMethod).toBe('LOCAL_ATOMIC_READ_TRANSACTION');
      expect(exportResult.provenance.pointInTimeConsistent).toBe(true);
      expect(exportResult.sizeBytes).toBeGreaterThan(0);

      // Verify the exported bundle passes validateRecoveryBundle
      const validation = validateRecoveryBundle(exportResult.bundle, {
        trustedKeys: {
          [keyPairA.keyId]: keyPairA.publicKey
        },
        requireSignature: true
      });

      expect(validation.valid).toBe(true);
      expect(validation.bundle?.signature?.algorithm).toBe('ed25519');
    });

    it('19. assertValidRecoveryBundle throws BundleValidationError on corrupted signed payload', () => {
      const exportResult = exportConsistentLocalSnapshot(sqliteDb as any, {
        snapshotId: 'd1_snap_1_20261021T120000Z_export_corrupt',
        createdAt: '2026-10-21T12:00:00.000Z',
        signingKey: {
          keyId: keyPairA.keyId,
          privateKey: keyPairA.privateKey
        }
      });

      // Tamper with serialized JSON string
      const tamperedJson = exportResult.serializedBundleJson.replace(/"views_remaining":\s*4/, '"views_remaining": 999');

      expect(() => {
        assertValidRecoveryBundle(tamperedJson, {
          trustedKeys: {
            [keyPairA.keyId]: keyPairA.publicKey
          },
          requireSignature: true
        });
      }).toThrow(BundleValidationError);
    });
  });
});