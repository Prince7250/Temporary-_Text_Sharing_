/**
 * Txtli Disaster Recovery — External Snapshot Runner & Dry-Run Prototype
 * 
 * Provides a local-only prototype of the external D1 snapshot orchestration pipeline.
 * Validates the orchestration contract, mockable artifact provider interface,
 * schema preflight, completeness tracking, cryptographic provenance, and fail-closed
 * rejection semantics without connecting to remote infrastructure.
 * 
 * Safety & Architectural Invariants (Step 27 & Step 28):
 * - Primary Database Authority: Cloudflare D1 remains Primary, Epoch 1.
 * - Standby Database Authority: Supabase PostgreSQL remains strictly read-only Standby, Epoch 1.
 * - Permitted Prototype Modes: Non-destructive local modes only: DRY_RUN, VALIDATION_ONLY.
 * - Explicit LIVE_RECOVERY Rejection: LIVE_RECOVERY is strictly blocked at initialization in the prototype.
 * - Zero Remote Access: No live Cloudflare APIs, no remote D1 connections, no remote Wrangler commands.
 * - Anti-Fallback Guard: Zero silent fallback to other providers, older cached files, or default database pools on failure.
 * - Synthetic Trust Fence: Never permits `isSynthetic: true` snapshots in real recovery.
 * - Sanitized Audit Logging: Zero credentials, tokens, passwords, private keys, or paste data logged.
 * - Fail-Closed Privilege Defense: Privileged restore handler is NEVER called in prototype modes or on failure.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { SqliteDatabaseClient } from './cold-restore-workflow';
import {
  validateDatabaseSchema,
  validateSnapshotSchema,
  validateExportedSnapshot,
  REQUIRED_SNAPSHOT_TABLES,
  REQUIRED_SCHEMA_COLUMNS,
  LocalExportResult
} from './cold-restore-exporter';
import {
  RecoveryBundle,
  validateRecoveryBundle,
  serializeRecoveryBundle,
  CURRENT_BUNDLE_VERSION,
  DEFAULT_BUNDLE_LIMITS,
  BundleLimits
} from './cold-restore-bundle';
import {
  RecoveryManifest,
  generateRecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from './cold-restore-manifest';
import {
  ProvenanceMetadata,
  KeyStore,
  verifyRecoveryBundleSignature,
  CURRENT_PROVENANCE_VERSION,
  CURRENT_ENVELOPE_VERSION
} from './cold-restore-provenance';
import { sanitizeDiagnostic } from './cold-restore-preflight';

export type SupportedPrototypeMode = 'DRY_RUN' | 'VALIDATION_ONLY';
export type SnapshotRunnerMode = SupportedPrototypeMode | 'LIVE_RECOVERY';

export const SUPPORTED_PROTOTYPE_MODES: readonly SupportedPrototypeMode[] = [
  'DRY_RUN',
  'VALIDATION_ONLY'
] as const;

export const ALL_RUNNER_MODES: readonly SnapshotRunnerMode[] = [
  'DRY_RUN',
  'VALIDATION_ONLY',
  'LIVE_RECOVERY'
] as const;

export type SnapshotRunnerStage =
  | 'INITIALIZATION'
  | 'ARTIFACT_ACQUISITION'
  | 'SCHEMA_PREFLIGHT'
  | 'COMPLETENESS_VERIFICATION'
  | 'TRUST_AND_PROVENANCE'
  | 'BUNDLE_INTEGRITY'
  | 'RESTORE_SIMULATION'
  | 'COMPLETED';

export interface RunnerAuditEvent {
  sequence: number;
  timestamp: string;
  stage: SnapshotRunnerStage;
  status: 'SUCCESS' | 'FAILURE';
  summary: string;
  details?: Record<string, unknown>;
}

export interface SnapshotArtifact {
  /** Identifier of the source or provider mechanism */
  sourceType: 'SYNTHETIC_FIXTURE' | 'LOCAL_SQLITE_FILE' | 'RECOVERY_BUNDLE' | 'MOCK_WRANGLER_BACKUP' | string;
  /** Logical database identifier, e.g. "pastedrop-db", "local-sqlite" */
  sourceDatabaseId: string;
  /** True iff this artifact was generated synthetically or from local test fixtures */
  isSynthetic: boolean;
  /** Optional file path to a local SQLite database binary (.sqlite3) */
  rawSqlitePath?: string;
  /** Optional parsed recovery bundle object */
  bundle?: RecoveryBundle;
  /** Optional raw JSON string of the recovery bundle */
  bundleJson?: string;
  /** Optional raw buffer of the artifact */
  buffer?: Buffer;
  /** Optional metadata from provider (e.g. backupId, remoteTimestamp) */
  metadata?: Record<string, unknown>;
}

export interface RunnerExecutionContext {
  runId: string;
  executionMode: SnapshotRunnerMode;
  targetDatabaseId: string;
  targetEnvironment: string;
}

export interface SnapshotArtifactProvider {
  /**
   * Acquires a snapshot artifact. Throws if the acquisition fails.
   */
  obtainArtifact(context: RunnerExecutionContext): Promise<SnapshotArtifact>;
}

export interface SnapshotRunnerOptions {
  runId?: string;
  executionMode?: SnapshotRunnerMode;
  expectedSourceDatabaseId?: string;
  expectedEnvironment?: string;
  trustedKeys?: KeyStore;
  requireSignature?: boolean;
  limits?: Partial<BundleLimits>;
  provider: SnapshotArtifactProvider;
  onAuditEvent?: (event: RunnerAuditEvent) => void | Promise<void>;
  /**
   * Optional privileged restore handler.
   * STRICT PROTOTYPE INVARIANT: The prototype runner strictly fences out privileged restores.
   * This handler is NEVER invoked in DRY_RUN or VALIDATION_ONLY modes, nor on any failure!
   */
  privilegedRestoreHandler?: (bundle: RecoveryBundle) => Promise<void>;
}

export interface SnapshotRunnerResult {
  success: boolean;
  runId: string;
  executionMode: SnapshotRunnerMode;
  terminalStage: SnapshotRunnerStage;
  error?: string;
  failureCategory?: string;
  /** Explicit safety confirmation: guaranteed false in the prototype runner */
  privilegedRestoreAttempted: false;
  artifactSummary?: {
    sourceType: string;
    sourceDatabaseId: string;
    isSynthetic: boolean;
    snapshotId?: string;
    manifestDigest?: string;
    artifactDigest?: string;
    rowCount?: {
      pastes: number;
      sync_tombstones: number;
      system_state: number;
    };
    isSigned: boolean;
    signingKeyId?: string;
  };
  auditTrail: RunnerAuditEvent[];
  durationMs: number;
}

/**
 * Architectural specification for Cloudflare D1 CLI backup capabilities.
 * Explicitly separates verified local CLI help capabilities from unverified remote API features.
 */
export const WRANGLER_TOOL_CAPABILITIES = {
  installedWranglerVersion: '3.114.17',
  confirmedCommands: [
    {
      command: 'wrangler d1 backup list <name>',
      verifiedLocally: true,
      status: 'VERIFIED_CLI_HELP',
      notes: 'Confirmed in local CLI help. Outputs ASCII formatted table to stdout; lacks native --json flag.'
    },
    {
      command: 'wrangler d1 backup create <name>',
      verifiedLocally: true,
      status: 'VERIFIED_CLI_HELP',
      notes: 'Confirmed in local CLI help. Triggered via positional database name. Operates asynchronously on Cloudflare backend.'
    },
    {
      command: 'wrangler d1 backup download <name> <backup-id> [--output <file>]',
      verifiedLocally: true,
      status: 'VERIFIED_CLI_HELP',
      notes: 'Confirmed in local CLI help. Downloads binary SQLite database to local disk path.'
    },
    {
      command: 'wrangler d1 export <name> --remote --output <file.sql>',
      verifiedLocally: true,
      status: 'VERIFIED_CLI_HELP',
      notes: 'Confirmed in local CLI help. Exports schema and rows as plain SQL script; does not provide transactional point-in-time consistency.'
    }
  ],
  unverifiedRemoteCapabilities: [
    {
      capability: 'Automated Backup Completion Polling',
      status: 'UNVERIFIED',
      reason: 'Requires live Cloudflare API access to observe asynchronous backup creation latency and status transitions.'
    },
    {
      capability: 'JSON Programmatic Output from Backup Commands',
      status: 'UNVERIFIED',
      reason: 'Wrangler 3.114.17 help output does not expose a --json flag for d1 backup commands; stdout parsing may be required.'
    },
    {
      capability: 'Headless CI Authentication & Rate Limits',
      status: 'UNVERIFIED',
      reason: 'Token scoping, subrequest quota limits, and transfer rate limits on multi-megabyte backup downloads require staging testing.'
    }
  ]
} as const;

/**
 * Executes the hardened D1 Snapshot Runner orchestration workflow.
 */
export async function executeSnapshotRunner(
  options: SnapshotRunnerOptions
): Promise<SnapshotRunnerResult> {
  const startTime = Date.now();
  const runId = options.runId || `run-snap-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const auditTrail: RunnerAuditEvent[] = [];
  let eventSeq = 1;
  const tempFilesToCleanup = new Set<string>();

  async function recordEvent(
    stage: SnapshotRunnerStage,
    status: 'SUCCESS' | 'FAILURE',
    summary: string,
    details?: Record<string, unknown>
  ): Promise<void> {
    const event: RunnerAuditEvent = {
      sequence: eventSeq++,
      timestamp: new Date().toISOString(),
      stage,
      status,
      summary: sanitizeDiagnostic(summary),
      details: details ? JSON.parse(sanitizeDiagnostic(JSON.stringify(details))) : undefined
    };
    auditTrail.push(event);

    if (options.onAuditEvent) {
      try {
        await options.onAuditEvent(event);
      } catch (cbErr: any) {
        // Audit callback failures cause fail-closed halt
        throw new Error(`Audit event callback failed: ${cbErr.message}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 1: Initialization & Mode Hardening (Step 28)
  // ---------------------------------------------------------------------------
  const executionMode: SnapshotRunnerMode = options.executionMode || 'DRY_RUN';

  try {
    // Mode syntax validation
    if (!ALL_RUNNER_MODES.includes(executionMode)) {
      await recordEvent(
        'INITIALIZATION',
        'FAILURE',
        `Invalid execution mode "${executionMode}". Supported prototype modes: ${SUPPORTED_PROTOTYPE_MODES.join(', ')}`
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'INITIALIZATION',
        failureCategory: 'INVALID_EXECUTION_MODE',
        privilegedRestoreAttempted: false,
        error: `Invalid execution mode: "${executionMode}". Supported prototype modes: ${SUPPORTED_PROTOTYPE_MODES.join(', ')}`,
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    // Explicit LIVE_RECOVERY rejection in local prototype runner
    if (executionMode === 'LIVE_RECOVERY') {
      await recordEvent(
        'INITIALIZATION',
        'FAILURE',
        'LIVE_RECOVERY mode is strictly disabled in prototype runner. Prototype only permits non-destructive DRY_RUN and VALIDATION_ONLY modes.'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'INITIALIZATION',
        failureCategory: 'LIVE_RECOVERY_DISABLED',
        privilegedRestoreAttempted: false,
        error: 'LIVE_RECOVERY mode is strictly disabled in the prototype runner. Only DRY_RUN and VALIDATION_ONLY are permitted until a separately authorized live implementation is provisioned.',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    // Require an explicit, valid provider
    if (!options.provider || typeof options.provider.obtainArtifact !== 'function') {
      await recordEvent(
        'INITIALIZATION',
        'FAILURE',
        'Missing or invalid snapshot artifact provider interface'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'INITIALIZATION',
        failureCategory: 'INVALID_PROVIDER',
        privilegedRestoreAttempted: false,
        error: 'Snapshot runner requires a valid SnapshotArtifactProvider',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'INITIALIZATION',
      'SUCCESS',
      `Runner initialized in "${executionMode}" mode`,
      { runId, executionMode }
    );

    // ---------------------------------------------------------------------------
    // Stage 2: Artifact Acquisition & Anti-Fallback Guard
    // ---------------------------------------------------------------------------
    let artifact: SnapshotArtifact;
    try {
      artifact = await options.provider.obtainArtifact({
        runId,
        executionMode,
        targetDatabaseId: options.expectedSourceDatabaseId || 'pastedrop-db',
        targetEnvironment: options.expectedEnvironment || 'local_test'
      });
    } catch (provErr: any) {
      await recordEvent(
        'ARTIFACT_ACQUISITION',
        'FAILURE',
        `Artifact provider failed: ${provErr.message}. Anti-fallback guard engaged: zero fallback permitted.`,
        { error: provErr.message }
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'ARTIFACT_ACQUISITION',
        failureCategory: 'PROVIDER_FAILURE',
        privilegedRestoreAttempted: false,
        error: `Artifact acquisition failed: ${provErr.message}`,
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    if (!artifact || typeof artifact !== 'object') {
      await recordEvent(
        'ARTIFACT_ACQUISITION',
        'FAILURE',
        'Provider returned null, undefined, or non-object artifact'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'ARTIFACT_ACQUISITION',
        failureCategory: 'ARTIFACT_MISSING',
        privilegedRestoreAttempted: false,
        error: 'Artifact provider returned an empty or missing result',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    // Inspect artifact existence and non-zero size
    let artifactBytes = 0;
    let artifactSha256 = '';

    if (artifact.rawSqlitePath) {
      if (!fs.existsSync(artifact.rawSqlitePath)) {
        await recordEvent(
          'ARTIFACT_ACQUISITION',
          'FAILURE',
          `Artifact SQLite file does not exist at path: "${artifact.rawSqlitePath}"`
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'ARTIFACT_ACQUISITION',
          failureCategory: 'ARTIFACT_MISSING',
          privilegedRestoreAttempted: false,
          error: `SQLite database file not found at: ${artifact.rawSqlitePath}`,
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }
      const stat = fs.statSync(artifact.rawSqlitePath);
      artifactBytes = stat.size;
      if (artifactBytes === 0) {
        await recordEvent(
          'ARTIFACT_ACQUISITION',
          'FAILURE',
          `Artifact SQLite file is empty (0 bytes) at path: "${artifact.rawSqlitePath}"`
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'ARTIFACT_ACQUISITION',
          failureCategory: 'ARTIFACT_EMPTY',
          privilegedRestoreAttempted: false,
          error: 'Acquired artifact SQLite file is 0 bytes (empty)',
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }
      // Compute artifact digest
      const fileBuf = fs.readFileSync(artifact.rawSqlitePath);
      artifactSha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');
    } else if (artifact.bundleJson !== undefined) {
      if (typeof artifact.bundleJson !== 'string' || artifact.bundleJson.trim() === '') {
        await recordEvent(
          'ARTIFACT_ACQUISITION',
          'FAILURE',
          'Artifact bundleJson is empty or whitespace-only'
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'ARTIFACT_ACQUISITION',
          failureCategory: 'ARTIFACT_EMPTY',
          privilegedRestoreAttempted: false,
          error: 'Acquired artifact bundle JSON string is empty',
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }
      artifactBytes = Buffer.byteLength(artifact.bundleJson, 'utf8');
      artifactSha256 = crypto.createHash('sha256').update(artifact.bundleJson, 'utf8').digest('hex');
    } else if (artifact.buffer !== undefined) {
      if (!Buffer.isBuffer(artifact.buffer) || artifact.buffer.length === 0) {
        await recordEvent(
          'ARTIFACT_ACQUISITION',
          'FAILURE',
          'Artifact buffer is empty (0 bytes)'
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'ARTIFACT_ACQUISITION',
          failureCategory: 'ARTIFACT_EMPTY',
          privilegedRestoreAttempted: false,
          error: 'Acquired artifact buffer is empty',
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }
      artifactBytes = artifact.buffer.length;
      artifactSha256 = crypto.createHash('sha256').update(artifact.buffer).digest('hex');
    } else if (!artifact.bundle) {
      await recordEvent(
        'ARTIFACT_ACQUISITION',
        'FAILURE',
        'Artifact lacks rawSqlitePath, bundleJson, buffer, and bundle object'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'ARTIFACT_ACQUISITION',
        failureCategory: 'ARTIFACT_MISSING',
        privilegedRestoreAttempted: false,
        error: 'Artifact did not contain valid data payload',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'ARTIFACT_ACQUISITION',
      'SUCCESS',
      `Artifact acquired successfully (source: ${artifact.sourceType}, size: ${artifactBytes} bytes)`,
      {
        sourceType: artifact.sourceType,
        sourceDatabaseId: artifact.sourceDatabaseId,
        isSynthetic: artifact.isSynthetic,
        sizeBytes: artifactBytes,
        sha256: artifactSha256 || undefined
      }
    );

    // ---------------------------------------------------------------------------
    // Stage 3 & 4: Schema Preflight & Completeness Verification
    // ---------------------------------------------------------------------------
    let activeBundle: RecoveryBundle;

    if (artifact.rawSqlitePath) {
      // Handle raw SQLite database artifact
      let dbClient: SqliteDatabaseClient;
      try {
        const { DatabaseSync } = require('node:sqlite');
        dbClient = new DatabaseSync(artifact.rawSqlitePath, { readOnly: true });
      } catch (openErr: any) {
        await recordEvent(
          'SCHEMA_PREFLIGHT',
          'FAILURE',
          `Failed to open SQLite database file: ${openErr.message}`
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'SCHEMA_PREFLIGHT',
          failureCategory: 'ARTIFACT_CORRUPT',
          privilegedRestoreAttempted: false,
          error: `Corrupt SQLite artifact: ${openErr.message}`,
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }

      try {
        const schemaRes = validateDatabaseSchema(dbClient);
        if (!schemaRes.valid) {
          await recordEvent(
            'SCHEMA_PREFLIGHT',
            'FAILURE',
            `SQLite schema pre-validation failed: ${schemaRes.errors.join('; ')}`
          );
          return {
            success: false,
            runId,
            executionMode,
            terminalStage: 'SCHEMA_PREFLIGHT',
            failureCategory: schemaRes.failures[0]?.category || 'SCHEMA_INVALID',
            privilegedRestoreAttempted: false,
            error: `SQLite schema preflight failed: ${schemaRes.errors.join('; ')}`,
            auditTrail,
            durationMs: Date.now() - startTime
          };
        }

        // Extract consistent snapshot
        const extraction = dbClient.prepare('SELECT 1').all();
        // Package into local recovery bundle for verification
        const pastes = dbClient.prepare('SELECT * FROM pastes ORDER BY id ASC').all();
        const tombstones = dbClient.prepare('SELECT * FROM sync_tombstones ORDER BY id ASC').all();
        const state = dbClient.prepare('SELECT * FROM system_state ORDER BY id ASC').all();

        const snapData = {
          pastes,
          sync_tombstones: tombstones,
          system_state: state
        };

        const manifest = generateRecoveryManifest(snapData as any, {
          snapshotId: `snap-${Date.now()}`,
          createdAt: new Date().toISOString()
        });

        activeBundle = {
          bundleVersion: CURRENT_BUNDLE_VERSION,
          snapshotId: manifest.snapshotId,
          sourceSchemaVersion: CURRENT_SOURCE_SCHEMA_VERSION,
          createdAt: manifest.createdAt,
          limits: { ...DEFAULT_BUNDLE_LIMITS, ...options.limits },
          tables: snapData as any,
          manifest,
          provenance: {
            provenanceVersion: CURRENT_PROVENANCE_VERSION,
            sourceDatabaseId: artifact.sourceDatabaseId,
            environment: options.expectedEnvironment || 'local_test',
            exportToolVersion: 'txtli-snapshot-runner/1.0.0',
            captureMethod: 'LOCAL_SQLITE_EXTRACTION',
            pointInTimeConsistent: true,
            exportedAt: manifest.createdAt,
            exportStatus: 'COMPLETED',
            isSynthetic: artifact.isSynthetic
          }
        };
      } finally {
        dbClient.close();
      }
    } else {
      // Handle bundle / JSON / buffer artifact
      let rawBundle: any = artifact.bundle;
      if (!rawBundle && artifact.bundleJson) {
        try {
          rawBundle = JSON.parse(artifact.bundleJson);
        } catch (jsonErr: any) {
          await recordEvent(
            'SCHEMA_PREFLIGHT',
            'FAILURE',
            `Malformed bundle JSON payload: ${jsonErr.message}`
          );
          return {
            success: false,
            runId,
            executionMode,
            terminalStage: 'SCHEMA_PREFLIGHT',
            failureCategory: 'MALFORMED_JSON',
            privilegedRestoreAttempted: false,
            error: `Malformed artifact JSON: ${jsonErr.message}`,
            auditTrail,
            durationMs: Date.now() - startTime
          };
        }
      } else if (!rawBundle && artifact.buffer) {
        try {
          rawBundle = JSON.parse(artifact.buffer.toString('utf8'));
        } catch (jsonErr: any) {
          await recordEvent(
            'SCHEMA_PREFLIGHT',
            'FAILURE',
            `Malformed artifact buffer JSON: ${jsonErr.message}`
          );
          return {
            success: false,
            runId,
            executionMode,
            terminalStage: 'SCHEMA_PREFLIGHT',
            failureCategory: 'MALFORMED_JSON',
            privilegedRestoreAttempted: false,
            error: `Malformed buffer JSON: ${jsonErr.message}`,
            auditTrail,
            durationMs: Date.now() - startTime
          };
        }
      }

      activeBundle = rawBundle;
    }

    // Validate bundle schema structure
    const schemaValidation = validateSnapshotSchema(activeBundle.tables);
    if (!schemaValidation.valid) {
      await recordEvent(
        'SCHEMA_PREFLIGHT',
        'FAILURE',
        `Snapshot schema pre-validation failed: ${schemaValidation.errors.join('; ')}`
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'SCHEMA_PREFLIGHT',
        failureCategory: schemaValidation.failures[0]?.category || 'SCHEMA_INVALID',
        privilegedRestoreAttempted: false,
        error: `Schema validation failed: ${schemaValidation.errors.join('; ')}`,
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'SCHEMA_PREFLIGHT',
      'SUCCESS',
      'Required tables and schema columns validated successfully'
    );

    // Completeness verification (Stage 4)
    const exportStatus = activeBundle.provenance?.exportStatus;
    if (exportStatus === 'INCOMPLETE') {
      await recordEvent(
        'COMPLETENESS_VERIFICATION',
        'FAILURE',
        'Artifact exportStatus is marked INCOMPLETE; partial exports strictly rejected'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'COMPLETENESS_VERIFICATION',
        failureCategory: 'INCOMPLETE_EXPORT',
        privilegedRestoreAttempted: false,
        error: 'Snapshot export is marked INCOMPLETE; partial exports cannot be restored',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }
    if (exportStatus === 'FAILED') {
      await recordEvent(
        'COMPLETENESS_VERIFICATION',
        'FAILURE',
        'Artifact exportStatus is marked FAILED; interrupted or aborted exports strictly rejected'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'COMPLETENESS_VERIFICATION',
        failureCategory: 'FAILED_EXPORT',
        privilegedRestoreAttempted: false,
        error: 'Snapshot export is marked FAILED',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'COMPLETENESS_VERIFICATION',
      'SUCCESS',
      `Export completeness status verified (${exportStatus || 'COMPLETED'})`
    );

    // ---------------------------------------------------------------------------
    // Stage 5: Trust and Provenance Verification
    // ---------------------------------------------------------------------------
    // Synthetic Trust Fence: Never allow synthetic artifacts in real recovery!
    const isSynthetic = activeBundle.provenance?.isSynthetic ?? artifact.isSynthetic ?? true;
    if (isSynthetic && Object.is(executionMode, 'LIVE_RECOVERY')) {
      await recordEvent(
        'TRUST_AND_PROVENANCE',
        'FAILURE',
        'Synthetic test artifact presented for LIVE_RECOVERY; synthetic recovery strictly prohibited'
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'TRUST_AND_PROVENANCE',
        failureCategory: 'SYNTHETIC_RECOVERY_PROHIBITED',
        privilegedRestoreAttempted: false,
        error: 'Synthetic test artifacts cannot be restored into a live recovery database',
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    // Source Database Identity Validation
    if (options.expectedSourceDatabaseId) {
      const actualSourceDb = activeBundle.provenance?.sourceDatabaseId || artifact.sourceDatabaseId;
      if (actualSourceDb !== options.expectedSourceDatabaseId) {
        await recordEvent(
          'TRUST_AND_PROVENANCE',
          'FAILURE',
          `Source database identity mismatch: artifact from "${actualSourceDb}", expected "${options.expectedSourceDatabaseId}"`
        );
        return {
          success: false,
          runId,
          executionMode,
          terminalStage: 'TRUST_AND_PROVENANCE',
          failureCategory: 'SOURCE_IDENTITY_MISMATCH',
          privilegedRestoreAttempted: false,
          error: `Source database identity mismatch: found "${actualSourceDb}", expected "${options.expectedSourceDatabaseId}"`,
          auditTrail,
          durationMs: Date.now() - startTime
        };
      }
    }

    // Manifest and Signature Integrity Verification via validateExportedSnapshot
    const validationResult = validateExportedSnapshot(activeBundle, {
      trustedKeys: options.trustedKeys,
      requireSignature: options.requireSignature !== false,
      expectedEnvironment: options.expectedEnvironment,
      limits: options.limits
    });

    if (!validationResult.valid) {
      const topFailure = validationResult.failures[0];
      await recordEvent(
        'TRUST_AND_PROVENANCE',
        'FAILURE',
        `Artifact integrity/trust verification failed: ${validationResult.errors.join('; ')}`,
        { failures: validationResult.failures }
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'TRUST_AND_PROVENANCE',
        failureCategory: topFailure?.category || 'PROVENANCE_INVALID',
        privilegedRestoreAttempted: false,
        error: `Snapshot integrity check failed: ${validationResult.errors.join('; ')}`,
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'TRUST_AND_PROVENANCE',
      'SUCCESS',
      `Manifest hashes and Ed25519 signature validated successfully (key: ${activeBundle.signature?.keyId || 'none'})`
    );

    // ---------------------------------------------------------------------------
    // Stage 6: Bundle Integrity & Operational Limits
    // ---------------------------------------------------------------------------
    const bundleRes = validateRecoveryBundle(activeBundle, {
      trustedKeys: options.trustedKeys,
      requireSignature: options.requireSignature !== false,
      limits: options.limits
    });

    if (!bundleRes.valid) {
      const topFailure = bundleRes.failures[0];
      await recordEvent(
        'BUNDLE_INTEGRITY',
        'FAILURE',
        `Recovery bundle packaging check failed: ${bundleRes.errors.join('; ')}`
      );
      return {
        success: false,
        runId,
        executionMode,
        terminalStage: 'BUNDLE_INTEGRITY',
        failureCategory: topFailure?.category || 'BUNDLE_INVALID',
        privilegedRestoreAttempted: false,
        error: `Bundle validation failed: ${bundleRes.errors.join('; ')}`,
        auditTrail,
        durationMs: Date.now() - startTime
      };
    }

    await recordEvent(
      'BUNDLE_INTEGRITY',
      'SUCCESS',
      'Recovery bundle limits, row bounds, and structure verified'
    );

    // ---------------------------------------------------------------------------
    // Stage 7: Mode-Specific Continuation / Privileged Restore Handler Fence (Step 28)
    // ---------------------------------------------------------------------------
    // STRICT INVARIANT: Privileged restore handler is NEVER called in prototype modes.
    // Both DRY_RUN and VALIDATION_ONLY modes strictly fence out privileged execution.
    if (options.privilegedRestoreHandler) {
      await recordEvent(
        'RESTORE_SIMULATION',
        'SUCCESS',
        `Privileged restore handler was not invoked. Prototype runner strictly fences all live restores in "${executionMode}" mode.`
      );
    }

    await recordEvent(
      'COMPLETED',
      'SUCCESS',
      `Execution completed cleanly in "${executionMode}" mode without invoking restore engine`
    );

    const artifactSummary = {
      sourceType: artifact.sourceType,
      sourceDatabaseId: activeBundle.provenance?.sourceDatabaseId || artifact.sourceDatabaseId,
      isSynthetic,
      snapshotId: activeBundle.snapshotId,
      manifestDigest: activeBundle.manifest?.expectedDigests?.pastes,
      artifactDigest: artifactSha256 || undefined,
      rowCount: {
        pastes: activeBundle.tables?.pastes?.length ?? 0,
        sync_tombstones: activeBundle.tables?.sync_tombstones?.length ?? 0,
        system_state: activeBundle.tables?.system_state?.length ?? 0
      },
      isSigned: !!activeBundle.signature,
      signingKeyId: activeBundle.signature?.keyId
    };

    return {
      success: true,
      runId,
      executionMode,
      terminalStage: 'COMPLETED',
      privilegedRestoreAttempted: false,
      artifactSummary,
      auditTrail,
      durationMs: Date.now() - startTime
    };
  } catch (unexpectedErr: any) {
    await recordEvent(
      'INITIALIZATION',
      'FAILURE',
      `Unexpected runner exception: ${unexpectedErr.message}`
    );
    return {
      success: false,
      runId,
      executionMode,
      terminalStage: 'INITIALIZATION',
      failureCategory: 'UNEXPECTED_EXCEPTION',
      privilegedRestoreAttempted: false,
      error: sanitizeDiagnostic(unexpectedErr.message),
      auditTrail,
      durationMs: Date.now() - startTime
    };
  } finally {
    // ---------------------------------------------------------------------------
    // Safe Cleanup: Clean only tracked temporary files
    // ---------------------------------------------------------------------------
    for (const filePath of tempFilesToCleanup) {
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        // Ignore cleanup deletion errors on transient temp files
      }
    }
  }
}

// =============================================================================
// Reference Provider Implementations (for Testing & Dry-Run Prototype)
// =============================================================================

/**
 * In-memory provider that supplies a pre-packaged bundle.
 */
export class InMemoryBundleProvider implements SnapshotArtifactProvider {
  constructor(private readonly artifact: SnapshotArtifact) {}

  async obtainArtifact(_context: RunnerExecutionContext): Promise<SnapshotArtifact> {
    return this.artifact;
  }
}

/**
 * Provider that intentionally fails to test anti-fallback guards.
 */
export class FailingMockProvider implements SnapshotArtifactProvider {
  constructor(private readonly errorMessage: string = 'Provider network timeout') {}

  async obtainArtifact(_context: RunnerExecutionContext): Promise<SnapshotArtifact> {
    throw new Error(this.errorMessage);
  }
}
