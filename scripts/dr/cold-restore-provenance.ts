/**
 * Txtli Disaster Recovery — Snapshot Provenance & Cryptographic Signature Module
 * 
 * Provides versioned cryptographic provenance metadata, deterministic canonical signing
 * bytes generation, Ed25519 signing, and fail-closed pre-restore signature verification
 * for Txtli disaster recovery bundles.
 * 
 * Cryptographic Invariants & Security Boundaries (Step 18):
 * - Signature Algorithm: Pure Ed25519 exclusively. Any other algorithm is rejected.
 * - Injective Canonical Signing Payload: Strict domain-separated canonical string
 *   binding bundle version, snapshot ID, schema version, creation time, provenance
 *   metadata, manifest SHA-256 digest, and composite table digests.
 * - Independent Integrity vs. Authenticity:
 *   * SHA-256 detects bit rot or tampering assuming the manifest is trusted.
 *   * Ed25519 proves that the manifest and payload digest originated from an authorized
 *     private key matching a trusted KeyStore public key.
 * - Fail-Closed: Missing signatures (when required), unknown key IDs, tampered payloads,
 *   altered metadata, malformed signatures, or wrong keys immediately halt restore.
 * - Key Hygiene: Ephemeral keys for tests only; private keys are never serialized into
 *   bundles, committed to source control, or logged.
 */

import crypto, { KeyObject } from 'crypto';
import { RecoveryManifest } from './cold-restore-manifest';
import {
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset
} from './cold-restore-etl';
import {
  serializePastesTable,
  serializeTombstonesTable,
  serializeSystemStateTable,
  computeCanonicalSha256
} from './cold-restore-parity';

export const CURRENT_PROVENANCE_VERSION = 1;
export const CURRENT_ENVELOPE_VERSION = 1;
export const SUPPORTED_SIGNATURE_ALGORITHMS = ['ed25519'] as const;

export type SignatureAlgorithm = typeof SUPPORTED_SIGNATURE_ALGORITHMS[number];

/**
 * Metadata capturing source provenance, environment, and capture characteristics.
 */
export interface ProvenanceMetadata {
  /** Format version of the provenance record (must equal 1) */
  provenanceVersion: number;
  /** Logical database identifier, e.g. "pastedrop-db", "pastedrop-staging-db", "local-sqlite" */
  sourceDatabaseId: string;
  /** Environment tag: "production" | "staging" | "local_test" */
  environment: 'production' | 'staging' | 'local_test' | string;
  /** Version of the export tool, e.g. "txtli-dr-export/1.0.0" */
  exportToolVersion: string;
  /**
   * Explicit capture method used.
   * e.g. "LOCAL_ATOMIC_READ_TRANSACTION" | "LOCAL_SYNTHETIC_FIXTURE" |
   *      "CLOUDFLARE_D1_UNCOORDINATED_READ" | "CLOUDFLARE_BACKUP_RESTORE"
   * NOTE: Never claim point-in-time consistency unless guaranteed by the engine!
   */
  captureMethod: string;
  /** True iff the capture method mathematically guarantees transactional point-in-time isolation */
  pointInTimeConsistent: boolean;
  /** ISO 8601 UTC timestamp when export completed */
  exportedAt: string;
  /** Completeness indicator to prevent partial exports from being accepted */
  exportStatus?: 'COMPLETED' | 'INCOMPLETE' | 'FAILED';
  /** Marker indicating whether this snapshot was synthetically generated or from local tests */
  isSynthetic?: boolean;
}

/**
 * Versioned signature envelope containing cryptographic authentication data.
 */
export interface SignatureEnvelope {
  /** Format version of the signature envelope (must equal 1) */
  envelopeVersion: number;
  /** Cryptographic algorithm. Must be "ed25519" */
  algorithm: SignatureAlgorithm;
  /** Identifier of the key that produced this signature, mapped in trusted KeyStore */
  keyId: string;
  /** Hex-encoded Ed25519 digital signature (128 hex chars / 64 bytes) */
  signature: string;
  /** Hex-encoded SHA-256 digest of the canonical signed byte string */
  signedDigest: string;
}

export type ProvenanceFailureCategory =
  | 'MISSING_SIGNATURE'
  | 'MISSING_PROVENANCE'
  | 'UNSUPPORTED_VERSION'
  | 'UNSUPPORTED_ALGORITHM'
  | 'UNKNOWN_KEY_ID'
  | 'MALFORMED_SIGNATURE'
  | 'DIGEST_MISMATCH'
  | 'SIGNATURE_INVALID'
  | 'METADATA_MISMATCH'
  | 'CONSISTENCY_VIOLATION'
  | 'INCOMPLETE_EXPORT';

export interface ProvenanceValidationFailure {
  category: ProvenanceFailureCategory;
  field?: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface SignatureVerificationResult {
  valid: boolean;
  keyId?: string;
  algorithm?: string;
  signedDigest?: string;
  errors: string[];
  failures: ProvenanceValidationFailure[];
}

export interface EphemeralKeyPair {
  keyId: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
  publicKeyHex: string;
  privateKeyHex: string;
}

/**
 * Map of trusted key IDs to their public keys.
 * Accepts KeyObject, PEM string, or raw 32-byte Ed25519 public key (Buffer or hex).
 */
export type KeyStore = Record<string, KeyObject | string | Buffer>;

export interface SignBundleOptions {
  keyId: string;
  privateKey: KeyObject | string | Buffer;
  provenance: ProvenanceMetadata;
  algorithm?: SignatureAlgorithm;
}

export interface VerifySignatureOptions {
  /** Map of trusted key IDs to public keys. REQUIRED for signature verification */
  trustedKeys: KeyStore;
  /** If provided, asserts the signature was generated by this specific keyId */
  expectedKeyId?: string;
  /** If provided, asserts the provenance environment matches this value */
  expectedEnvironment?: string;
  /** If true, fails closed if pointInTimeConsistent is false */
  requirePointInTimeConsistency?: boolean;
  /** Allowed signature envelope versions. Defaults to [1] */
  supportedEnvelopeVersions?: number[];
  /** Allowed provenance versions. Defaults to [1] */
  supportedProvenanceVersions?: number[];
}

/**
 * Standard SPKI DER prefix for 32-byte Ed25519 public keys.
 */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Generates an ephemeral Ed25519 key pair for synthetic testing.
 * NEVER use this function to generate long-lived production keys.
 */
export function generateEphemeralTestKeyPair(keyId: string): EphemeralKeyPair {
  if (!keyId || typeof keyId !== 'string' || keyId.trim() === '') {
    throw new Error('keyId must be a non-empty string');
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const rawPriv = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);

  return {
    keyId,
    publicKey,
    privateKey,
    publicKeyHex: rawPub.toString('hex'),
    privateKeyHex: rawPriv.toString('hex')
  };
}

/**
 * Normalizes a public key input (KeyObject, PEM string, or 32-byte raw Buffer/hex) into a KeyObject.
 */
export function normalizePublicKey(rawKey: KeyObject | string | Buffer): KeyObject {
  if (rawKey && typeof rawKey === 'object' && 'type' in rawKey && (rawKey as KeyObject).type === 'public') {
    return rawKey as KeyObject;
  }

  if (typeof rawKey === 'string') {
    if (rawKey.includes('-----BEGIN PUBLIC KEY-----')) {
      return crypto.createPublicKey(rawKey);
    }
    // Assume hex string of 32 bytes (64 hex characters)
    if (/^[0-9a-fA-F]{64}$/.test(rawKey.trim())) {
      const rawBytes = Buffer.from(rawKey.trim(), 'hex');
      const der = Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]);
      return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    }
  }

  if (Buffer.isBuffer(rawKey) && rawKey.length === 32) {
    const der = Buffer.concat([ED25519_SPKI_PREFIX, rawKey]);
    return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  }

  throw new Error('Unsupported or malformed Ed25519 public key format');
}

/**
 * Normalizes a private key input into a KeyObject.
 */
export function normalizePrivateKey(rawKey: KeyObject | string | Buffer): KeyObject {
  if (rawKey && typeof rawKey === 'object' && 'type' in rawKey && (rawKey as KeyObject).type === 'private') {
    return rawKey as KeyObject;
  }

  if (typeof rawKey === 'string' && rawKey.includes('-----BEGIN PRIVATE KEY-----')) {
    return crypto.createPrivateKey(rawKey);
  }

  if (typeof rawKey === 'string' && /^[0-9a-fA-F]{64}$/.test(rawKey.trim())) {
    // 32-byte raw seed PKCS#8 prefix: 302e020100300506032b657004220420
    const rawBytes = Buffer.from(rawKey.trim(), 'hex');
    const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
    const der = Buffer.concat([pkcs8Prefix, rawBytes]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }

  if (Buffer.isBuffer(rawKey) && rawKey.length === 32) {
    const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
    const der = Buffer.concat([pkcs8Prefix, rawKey]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }

  throw new Error('Unsupported or malformed Ed25519 private key format');
}

/**
 * Computes a composite SHA-256 digest of all tables in the snapshot.
 */
export function computeTablesCompositeDigest(tables: {
  pastes?: unknown[];
  sync_tombstones?: unknown[];
  system_state?: unknown[];
  [tableName: string]: unknown;
}): string {
  const pastes = Array.isArray(tables?.pastes) ? tables.pastes : [];
  const tombstones = Array.isArray(tables?.sync_tombstones) ? tables.sync_tombstones : [];
  const state = Array.isArray(tables?.system_state) ? tables.system_state : [];

  const convertedPastes = convertPasteDataset(pastes as any);
  const convertedTombstones = convertTombstoneDataset(tombstones as any);
  const convertedState = convertSystemStateDataset(state as any);

  const pastesDigest = computeCanonicalSha256(serializePastesTable(convertedPastes));
  const tombstonesDigest = computeCanonicalSha256(serializeTombstonesTable(convertedTombstones));
  const stateDigest = computeCanonicalSha256(serializeSystemStateTable(convertedState));

  // Injective delimiter-separated combination
  const compositeString = `pastes:${pastesDigest}\ntombstones:${tombstonesDigest}\nsystem_state:${stateDigest}\n`;
  return crypto.createHash('sha256').update(compositeString, 'utf8').digest('hex');
}

/**
 * Computes a canonical SHA-256 digest of the recovery manifest.
 */
export function computeManifestDigest(manifest: RecoveryManifest): string {
  const pastesExpectedDigest = manifest.expectedDigests?.pastes ?? '';
  const pastesTableDigest = manifest.tables?.pastes?.sha256 ?? '';
  const tombstonesExpectedDigest = manifest.expectedDigests?.sync_tombstones ?? '';
  const tombstonesTableDigest = manifest.tables?.sync_tombstones?.sha256 ?? '';
  const stateExpectedDigest = manifest.expectedDigests?.system_state ?? '';
  const stateTableDigest = manifest.tables?.system_state?.sha256 ?? '';

  // Deterministic field representation of manifest
  const lines: string[] = [
    `manifest_version:${manifest.manifestVersion ?? manifest.manifest_version ?? 1}`,
    `snapshot_id:${manifest.snapshotId ?? manifest.snapshot_id ?? ''}`,
    `source_schema_version:${manifest.sourceSchemaVersion ?? manifest.source_schema_version ?? 8}`,
    `created_at:${manifest.createdAt ?? manifest.created_at ?? ''}`,
    `pastes_count:${manifest.expectedCounts?.pastes ?? manifest.tables?.pastes?.rowCount ?? 0}`,
    `pastes_expected_sha256:${pastesExpectedDigest}`,
    `pastes_table_sha256:${pastesTableDigest}`,
    `tombstones_count:${manifest.expectedCounts?.sync_tombstones ?? manifest.tables?.sync_tombstones?.rowCount ?? 0}`,
    `tombstones_expected_sha256:${tombstonesExpectedDigest}`,
    `tombstones_table_sha256:${tombstonesTableDigest}`,
    `state_count:${manifest.expectedCounts?.system_state ?? manifest.tables?.system_state?.rowCount ?? 0}`,
    `state_expected_sha256:${stateExpectedDigest}`,
    `state_table_sha256:${stateTableDigest}`
  ];
  return crypto.createHash('sha256').update(lines.join('\n') + '\n', 'utf8').digest('hex');
}

/**
 * Creates the exact, deterministic canonical byte sequence signed by Ed25519.
 * 
 * Domain Separation Tag: `TXTLI_DR_PROVENANCE_V1`
 * Fields are strictly sorted lexicographically with uniform delimiter separation.
 */
export function createCanonicalSigningBytes(input: {
  bundleVersion: number;
  snapshotId: string;
  sourceSchemaVersion: number;
  createdAt: string;
  provenance: ProvenanceMetadata;
  manifest: RecoveryManifest;
  tables: {
    pastes?: unknown[];
    sync_tombstones?: unknown[];
    system_state?: unknown[];
  };
  signatureMetadata: {
    algorithm: string;
    keyId: string;
  };
}): Buffer {
  const manifestDigest = computeManifestDigest(input.manifest);
  const tablesCompositeDigest = computeTablesCompositeDigest(input.tables);

  const lines: string[] = [
    'TXTLI_DR_PROVENANCE_V1',
    `algorithm:${input.signatureMetadata.algorithm}`,
    `bundle_version:${input.bundleVersion}`,
    `capture_method:${input.provenance.captureMethod}`,
    `created_at:${input.createdAt}`,
    `environment:${input.provenance.environment}`,
    `export_tool_version:${input.provenance.exportToolVersion}`,
    `key_id:${input.signatureMetadata.keyId}`,
    `manifest_sha256:${manifestDigest}`,
    `point_in_time_consistent:${input.provenance.pointInTimeConsistent === true ? 'true' : 'false'}`,
    `provenance_version:${input.provenance.provenanceVersion}`,
    `snapshot_id:${input.snapshotId}`,
    `source_database_id:${input.provenance.sourceDatabaseId}`,
    `source_schema_version:${input.sourceSchemaVersion}`,
    `tables_composite_sha256:${tablesCompositeDigest}`
  ];

  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

/**
 * Digitally signs a recovery bundle using Ed25519, producing an authenticated bundle.
 */
export function signRecoveryBundle<T extends {
  bundleVersion?: number;
  bundle_version?: number;
  snapshotId?: string;
  snapshot_id?: string;
  sourceSchemaVersion?: number;
  source_schema_version?: number;
  createdAt?: string;
  created_at?: string;
  limits?: any;
  tables: any;
  manifest: RecoveryManifest;
  [key: string]: any;
}>(bundle: T, options: SignBundleOptions): T & { provenance: ProvenanceMetadata; signature: SignatureEnvelope } {
  if (!options || typeof options !== 'object') {
    throw new Error('Signing options must be provided');
  }

  const algorithm = options.algorithm ?? 'ed25519';
  if (algorithm !== 'ed25519') {
    throw new Error(`Unsupported signing algorithm: "${algorithm}". Only "ed25519" is supported.`);
  }

  if (!options.keyId || typeof options.keyId !== 'string' || options.keyId.trim() === '') {
    throw new Error('keyId must be a non-empty string');
  }

  if (!options.provenance || typeof options.provenance !== 'object') {
    throw new Error('provenance metadata must be provided');
  }

  const bundleVersion = bundle.bundleVersion ?? bundle.bundle_version ?? 1;
  const snapshotId = bundle.snapshotId ?? bundle.snapshot_id ?? '';
  const sourceSchemaVersion = bundle.sourceSchemaVersion ?? bundle.source_schema_version ?? 8;
  const createdAt = bundle.createdAt ?? bundle.created_at ?? '';

  if (!snapshotId) throw new Error('Bundle is missing snapshotId');
  if (!createdAt) throw new Error('Bundle is missing createdAt');
  if (!bundle.manifest) throw new Error('Bundle is missing recovery manifest');
  if (!bundle.tables) throw new Error('Bundle is missing tables container');

  const provenance: ProvenanceMetadata = {
    provenanceVersion: options.provenance.provenanceVersion ?? CURRENT_PROVENANCE_VERSION,
    sourceDatabaseId: options.provenance.sourceDatabaseId || 'unknown',
    environment: options.provenance.environment || 'local_test',
    exportToolVersion: options.provenance.exportToolVersion || 'txtli-dr-export/1.0.0',
    captureMethod: options.provenance.captureMethod || 'LOCAL_SYNTHETIC_FIXTURE',
    pointInTimeConsistent: options.provenance.pointInTimeConsistent === true,
    exportedAt: options.provenance.exportedAt || createdAt,
    exportStatus: options.provenance.exportStatus,
    isSynthetic: options.provenance.isSynthetic
  };

  const canonicalBytes = createCanonicalSigningBytes({
    bundleVersion,
    snapshotId,
    sourceSchemaVersion,
    createdAt,
    provenance,
    manifest: bundle.manifest,
    tables: bundle.tables,
    signatureMetadata: {
      algorithm,
      keyId: options.keyId
    }
  });

  const signedDigest = crypto.createHash('sha256').update(canonicalBytes).digest('hex');
  const privateKeyObj = normalizePrivateKey(options.privateKey);
  const signatureBytes = crypto.sign(null, canonicalBytes, privateKeyObj);
  const signatureHex = signatureBytes.toString('hex');

  const signatureEnvelope: SignatureEnvelope = {
    envelopeVersion: CURRENT_ENVELOPE_VERSION,
    algorithm: 'ed25519',
    keyId: options.keyId,
    signature: signatureHex,
    signedDigest
  };

  return {
    ...bundle,
    provenance,
    signature: signatureEnvelope
  };
}

/**
 * Verifies the cryptographic provenance and Ed25519 signature of a recovery bundle.
 * Fails closed upon any discrepancy, algorithm mismatch, or unknown key.
 */
export function verifyRecoveryBundleSignature(
  bundle: any,
  options: VerifySignatureOptions
): SignatureVerificationResult {
  const failures: ProvenanceValidationFailure[] = [];

  if (!bundle || typeof bundle !== 'object') {
    failures.push({
      category: 'MISSING_SIGNATURE',
      message: 'Bundle must be an object'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  // 1. Signature Envelope Presence
  const sig = bundle.signature;
  if (!sig || typeof sig !== 'object') {
    failures.push({
      category: 'MISSING_SIGNATURE',
      message: 'Recovery bundle lacks required signature envelope'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  // 2. Provenance Metadata Presence
  const prov = bundle.provenance;
  if (!prov || typeof prov !== 'object') {
    failures.push({
      category: 'MISSING_PROVENANCE',
      message: 'Recovery bundle lacks required provenance metadata'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  // 3. Envelope Version Check
  const envelopeVersion = sig.envelopeVersion ?? sig.envelope_version;
  const supportedEnvelopeVersions = options.supportedEnvelopeVersions ?? [CURRENT_ENVELOPE_VERSION];
  if (typeof envelopeVersion !== 'number' || !supportedEnvelopeVersions.includes(envelopeVersion)) {
    failures.push({
      category: 'UNSUPPORTED_VERSION',
      field: 'envelopeVersion',
      message: `Unsupported signature envelope version: ${envelopeVersion}`,
      expected: supportedEnvelopeVersions,
      actual: envelopeVersion
    });
  }

  // 4. Provenance Version Check
  const provenanceVersion = prov.provenanceVersion ?? prov.provenance_version;
  const supportedProvenanceVersions = options.supportedProvenanceVersions ?? [CURRENT_PROVENANCE_VERSION];
  if (typeof provenanceVersion !== 'number' || !supportedProvenanceVersions.includes(provenanceVersion)) {
    failures.push({
      category: 'UNSUPPORTED_VERSION',
      field: 'provenanceVersion',
      message: `Unsupported provenance version: ${provenanceVersion}`,
      expected: supportedProvenanceVersions,
      actual: provenanceVersion
    });
  }

  // 5. Algorithm Check (Defends against algorithm confusion / downgrade)
  const algorithm = (sig.algorithm || '').toLowerCase();
  if (algorithm !== 'ed25519') {
    failures.push({
      category: 'UNSUPPORTED_ALGORITHM',
      field: 'algorithm',
      message: `Unsupported or dangerous signature algorithm: "${sig.algorithm}". Only "ed25519" is allowed.`,
      expected: 'ed25519',
      actual: sig.algorithm
    });
  }

  // 6. Key ID & Trust Check
  const keyId = sig.keyId ?? sig.key_id;
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    failures.push({
      category: 'UNKNOWN_KEY_ID',
      field: 'keyId',
      message: 'Signature envelope keyId is missing or empty'
    });
  } else {
    if (options.expectedKeyId && keyId !== options.expectedKeyId) {
      failures.push({
        category: 'UNKNOWN_KEY_ID',
        field: 'keyId',
        message: `Key ID mismatch: bundle signed with "${keyId}", expected "${options.expectedKeyId}"`,
        expected: options.expectedKeyId,
        actual: keyId
      });
    }

    if (!options.trustedKeys || !(keyId in options.trustedKeys)) {
      failures.push({
        category: 'UNKNOWN_KEY_ID',
        field: 'keyId',
        message: `Signing keyId "${keyId}" is not present in the trusted KeyStore`,
        actual: keyId
      });
    }
  }

  // 7. Signature Format & Length Check
  const signatureHex = sig.signature;
  if (typeof signatureHex !== 'string' || !/^[0-9a-fA-F]{128}$/.test(signatureHex.trim())) {
    failures.push({
      category: 'MALFORMED_SIGNATURE',
      field: 'signature',
      message: 'Ed25519 signature must be exactly 128 hex characters (64 bytes)'
    });
  }

  // 8. Expected Environment Check (if requested)
  if (options.expectedEnvironment && prov.environment !== options.expectedEnvironment) {
    failures.push({
      category: 'METADATA_MISMATCH',
      field: 'environment',
      message: `Provenance environment mismatch: bundle is from "${prov.environment}", expected "${options.expectedEnvironment}"`,
      expected: options.expectedEnvironment,
      actual: prov.environment
    });
  }

  // 9. Point-in-Time Consistency Check (if requested)
  if (options.requirePointInTimeConsistency && prov.pointInTimeConsistent !== true) {
    failures.push({
      category: 'CONSISTENCY_VIOLATION',
      field: 'pointInTimeConsistent',
      message: `Bundle capture method "${prov.captureMethod}" does not guarantee point-in-time consistency`,
      expected: true,
      actual: prov.pointInTimeConsistent
    });
  }

  // 10. Export Completeness Check
  if (prov.exportStatus && prov.exportStatus !== 'COMPLETED') {
    failures.push({
      category: 'INCOMPLETE_EXPORT',
      field: 'exportStatus',
      message: `Recovery bundle snapshot export is marked as "${prov.exportStatus}"; incomplete or failed exports cannot be verified or restored`,
      expected: 'COMPLETED',
      actual: prov.exportStatus
    });
  }

  // If structural checks failed, return before cryptographic verification
  if (failures.length > 0) {
    return {
      valid: false,
      keyId,
      algorithm,
      signedDigest: sig.signedDigest,
      errors: failures.map(f => f.message),
      failures
    };
  }

  // 10. Cryptographic Signature Verification
  try {
    const trustedKeyRaw = options.trustedKeys[keyId];
    const publicKey = normalizePublicKey(trustedKeyRaw);

    const bundleVersion = bundle.bundleVersion ?? bundle.bundle_version ?? 1;
    const snapshotId = bundle.snapshotId ?? bundle.snapshot_id ?? '';
    const sourceSchemaVersion = bundle.sourceSchemaVersion ?? bundle.source_schema_version ?? 8;
    const createdAt = bundle.createdAt ?? bundle.created_at ?? '';

    const canonicalBytes = createCanonicalSigningBytes({
      bundleVersion,
      snapshotId,
      sourceSchemaVersion,
      createdAt,
      provenance: prov,
      manifest: bundle.manifest,
      tables: bundle.tables,
      signatureMetadata: {
        algorithm: 'ed25519',
        keyId
      }
    });

    const expectedSignedDigest = crypto.createHash('sha256').update(canonicalBytes).digest('hex');

    if (sig.signedDigest && sig.signedDigest !== expectedSignedDigest) {
      failures.push({
        category: 'DIGEST_MISMATCH',
        field: 'signedDigest',
        message: 'Signed digest in envelope does not match computed canonical signing digest',
        expected: expectedSignedDigest,
        actual: sig.signedDigest
      });
    }

    const signatureBuffer = Buffer.from(signatureHex.trim(), 'hex');
    const isSignatureValid = crypto.verify(null, canonicalBytes, publicKey, signatureBuffer);

    if (!isSignatureValid) {
      failures.push({
        category: 'SIGNATURE_INVALID',
        field: 'signature',
        message: `Cryptographic Ed25519 signature verification failed for keyId "${keyId}". Payload or metadata was altered.`
      });
    }
  } catch (err: any) {
    failures.push({
      category: 'SIGNATURE_INVALID',
      message: `Cryptographic verification error: ${err.message || String(err)}`
    });
  }

  const valid = failures.length === 0;
  return {
    valid,
    keyId,
    algorithm: 'ed25519',
    signedDigest: sig.signedDigest,
    errors: failures.map(f => f.message),
    failures
  };
}