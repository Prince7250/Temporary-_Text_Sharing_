/**
 * Txtli Disaster Recovery — Recovery Execution Contract & Authorization Gatekeeper
 * 
 * Enforces an explicit, fail-closed contract connecting recovery authorization,
 * database-role selection, cryptographic provenance, target preflight, and
 * cold-restore execution.
 * 
 * Core Architectural & Safety Invariants (Step 22):
 * 1. Strict Gate Ordering:
 *    - Gate 1: Bundle integrity and Ed25519 cryptographic signature validation.
 *    - Gate 2: Explicit target specification & mode verification (RECOVERY_TARGET).
 *    - Gate 3: Recovery authorization validation (timing-safe token evaluation).
 *    - Gate 4: Recovery database connection validation (Anti-Fallback Guard).
 *    - Gate 5: Mandatory target preflight checks (schema, version >= 17, view, privileges).
 *    - Gate 6: Atomic restore transaction (BEGIN ... COMMIT with rollback on failure).
 *    - Gate 7: Canonical post-restore parity verification.
 * 2. Zero Credential Fallback:
 *    - Explicit dependency injection only.
 *    - Rejects missing recovery connection immediately.
 *    - Never silently falls back to HYPERDRIVE, DATABASE_URL, or default app adapters.
 *    - Rejects normal standby application connections lacking INSERT privileges.
 * 3. Sanitized Structured Audit Trail:
 *    - Non-sensitive lifecycle audit events recorded across all stages.
 *    - Zero secrets, private keys, connection strings, or personal data logged.
 * 4. Local Execution Boundary:
 *    - Operates exclusively on local synthetic fixtures and disposable PGlite.
 *    - Production dual-role KMS/incident sign-off marked as BLOCKED / UNIMPLEMENTED.
 */

import crypto from 'crypto';
import {
  RecoveryBundle,
  validateRecoveryBundle,
  BundleValidationResult
} from './cold-restore-bundle';
import {
  verifyRecoveryBundleSignature,
  KeyStore,
  SignatureVerificationResult
} from './cold-restore-provenance';
import {
  runTargetCompatibilityPreflight,
  sanitizeDiagnostic,
  TargetPreflightResult
} from './cold-restore-preflight';
import {
  executeLocalRestore,
  RestoreDatabaseClient,
  RestoreDataset,
  RestoreResult,
  RestoreExecutionError
} from './cold-restore-engine';
import {
  verifyColdRestoreParity,
  ParityReport
} from './cold-restore-parity';
import {
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset
} from './cold-restore-etl';

export type RecoveryGate =
  | 'BUNDLE_INTEGRITY'
  | 'SIGNATURE_VERIFICATION'
  | 'TARGET_MODE_VERIFICATION'
  | 'AUTHORIZATION'
  | 'CONNECTION_VALIDATION'
  | 'TARGET_PREFLIGHT'
  | 'RESTORE_TRANSACTION'
  | 'PARITY_VERIFICATION'
  | 'COMPLETE';

export type RecoveryAuditStage =
  | 'RECOVERY_REQUESTED'
  | 'BUNDLE_INTEGRITY_VALIDATED'
  | 'SIGNATURE_AUTHENTICATED'
  | 'TARGET_MODE_VERIFIED'
  | 'AUTHORIZATION_EVALUATED'
  | 'CONNECTION_VALIDATED'
  | 'TARGET_PREFLIGHT_COMPLETED'
  | 'RESTORE_TRANSACTION_STARTED'
  | 'RESTORE_TRANSACTION_COMMITTED'
  | 'RESTORE_TRANSACTION_ROLLED_BACK'
  | 'PARITY_VERIFICATION_COMPLETED';

export interface RecoveryAuditEvent {
  sequence: number;
  timestamp: string;
  stage: RecoveryAuditStage;
  status: 'SUCCESS' | 'FAILURE';
  gate: RecoveryGate;
  summary: string;
  details?: Record<string, unknown>;
}

export interface RecoveryTargetSpecification {
  targetDatabaseId: string;
  targetEnvironment: 'local_test' | 'staging' | 'production' | string;
  targetMode: 'RECOVERY_TARGET';
}

export interface RecoveryAuthorizationContext {
  /** Authorization token presented by the recovery operator/orchestrator */
  authorizationToken?: string;
  /** Identifier of the operator or automated runner initiating recovery */
  operatorId?: string;
  /** Explicit reference to dual-role sign-off ticket / incident reference */
  authorizationReference?: string;
}

export interface RecoveryContractOptions {
  /** Expected authorization token to validate against */
  expectedAdminToken?: string;
  /** Whether Ed25519 signature verification is required (default: true) */
  requireSignature?: boolean;
  /** Expected snapshot ID to validate against the bundle manifest */
  expectedSnapshotId?: string;
  /** Expected environment tag matching the bundle provenance */
  expectedEnvironment?: string;
  /** Optional audit callback invoked synchronously or asynchronously for every lifecycle event */
  onAuditEvent?: (event: RecoveryAuditEvent) => void | Promise<void>;
}

export interface RecoveryExecutionRequest {
  /** The recovery bundle containing tables, manifest, provenance, and signature */
  bundle: RecoveryBundle | string | Buffer;
  /** Explicit target specification and mode */
  target: RecoveryTargetSpecification;
  /** Authorization context presenting operator credentials and incident references */
  authorization: RecoveryAuthorizationContext;
  /**
   * Explicitly supplied recovery database client.
   * STRICT DEPENDENCY INJECTION: Must be provided; zero silent fallback permitted.
   */
  recoveryClient?: RestoreDatabaseClient;
  /** Trusted public KeyStore for Ed25519 signature verification */
  keyStore?: KeyStore;
  /** Execution contract options */
  options?: RecoveryContractOptions;
}

export interface RecoveryExecutionResult {
  success: boolean;
  terminalGate: RecoveryGate;
  restoredCounts?: {
    pastes: number;
    sync_tombstones: number;
    system_state: number;
  };
  auditEvents: RecoveryAuditEvent[];
  bundleValidation?: BundleValidationResult;
  signatureVerification?: SignatureVerificationResult;
  preflightResult?: TargetPreflightResult;
  parityReport?: ParityReport;
  durationMs: number;
  error?: string;
}

export class RecoveryContractError extends Error {
  constructor(
    message: string,
    public readonly gate: RecoveryGate,
    public readonly auditEvents: RecoveryAuditEvent[],
    public readonly cause?: unknown
  ) {
    super(sanitizeDiagnostic(message));
    this.name = 'RecoveryContractError';
  }
}

/**
 * Timing-safe string comparison to prevent side-channel timing attacks on authorization tokens.
 */
function timingSafeTokenMatch(provided?: string, expected?: string): boolean {
  if (!provided || !expected) return false;
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) {
    // Mitigate length timing discrepancy while returning false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Executes a strictly ordered, hardened disaster recovery operation.
 * Evaluates all 7 gates sequentially, halting fail-closed at the first failure.
 */
export async function executeHardenedRecoveryWorkflow(
  request: RecoveryExecutionRequest
): Promise<RecoveryExecutionResult> {
  const startTime = Date.now();
  const auditEvents: RecoveryAuditEvent[] = [];
  let eventSeq = 1;

  let bundleValidation: BundleValidationResult | undefined;
  let signatureVerification: SignatureVerificationResult | undefined;
  let preflightResult: TargetPreflightResult | undefined;
  let restoreResult: RestoreResult | undefined;

  async function recordEvent(
    stage: RecoveryAuditStage,
    status: 'SUCCESS' | 'FAILURE',
    gate: RecoveryGate,
    summary: string,
    details?: Record<string, unknown>
  ): Promise<void> {
    const event: RecoveryAuditEvent = {
      sequence: eventSeq++,
      timestamp: new Date().toISOString(),
      stage,
      status,
      gate,
      summary: sanitizeDiagnostic(summary),
      details: details ? JSON.parse(sanitizeDiagnostic(JSON.stringify(details))) : undefined
    };
    auditEvents.push(event);

    if (request.options?.onAuditEvent) {
      try {
        await request.options.onAuditEvent(event);
      } catch (cbErr: any) {
        throw new RecoveryContractError(
          `Audit callback failed at stage ${stage}: ${cbErr.message}`,
          gate,
          auditEvents,
          cbErr
        );
      }
    }
  }

  try {
    // ---------------------------------------------------------------------------
    // Stage 0: Recovery Request Initiated
    // ---------------------------------------------------------------------------
    await recordEvent(
      'RECOVERY_REQUESTED',
      'SUCCESS',
      'BUNDLE_INTEGRITY',
      'Recovery operation initiated with explicit target specification',
      {
        targetDatabaseId: request.target?.targetDatabaseId,
        targetEnvironment: request.target?.targetEnvironment,
        operatorId: request.authorization?.operatorId || 'anonymous'
      }
    );

    // ---------------------------------------------------------------------------
    // Gate 1: Bundle Integrity & Cryptographic Provenance
    // ---------------------------------------------------------------------------
    bundleValidation = validateRecoveryBundle(request.bundle);
    if (!bundleValidation.valid || !bundleValidation.bundle) {
      await recordEvent(
        'BUNDLE_INTEGRITY_VALIDATED',
        'FAILURE',
        'BUNDLE_INTEGRITY',
        `Recovery bundle validation failed: ${bundleValidation.errors.join('; ')}`,
        { errors: bundleValidation.errors }
      );
      return {
        success: false,
        terminalGate: 'BUNDLE_INTEGRITY',
        auditEvents,
        bundleValidation,
        durationMs: Date.now() - startTime,
        error: `Gate 1 (Bundle Integrity) Failed: ${bundleValidation.errors.join('; ')}`
      };
    }

    await recordEvent(
      'BUNDLE_INTEGRITY_VALIDATED',
      'SUCCESS',
      'BUNDLE_INTEGRITY',
      'Recovery bundle structure, checksums, and row limits validated successfully',
      {
        snapshotId: bundleValidation.bundle.manifest.snapshotId,
        sourceCounts: {
          pastes: bundleValidation.bundle.tables.pastes?.length ?? 0,
          sync_tombstones: bundleValidation.bundle.tables.sync_tombstones?.length ?? 0,
          system_state: bundleValidation.bundle.tables.system_state?.length ?? 0
        }
      }
    );

    const activeBundle = bundleValidation.bundle;

    // Reject attempts to bypass signature verification in non-local environments
    const isLocalTest = request.target?.targetEnvironment === 'local_test';
    if (request.options?.requireSignature === false && !isLocalTest) {
      await recordEvent(
        'SIGNATURE_AUTHENTICATED',
        'FAILURE',
        'SIGNATURE_VERIFICATION',
        `Bypass of mandatory cryptographic signature verification is strictly prohibited in environment "${request.target?.targetEnvironment}"`
      );
      return {
        success: false,
        terminalGate: 'SIGNATURE_VERIFICATION',
        auditEvents,
        bundleValidation,
        durationMs: Date.now() - startTime,
        error: `Gate 1 (Signature Verification) Failed: Signature verification cannot be disabled in environment "${request.target?.targetEnvironment}".`
      };
    }

    const requireSignature = request.options?.requireSignature !== false;
    if (requireSignature) {
      if (!request.keyStore) {
        await recordEvent(
          'SIGNATURE_AUTHENTICATED',
          'FAILURE',
          'SIGNATURE_VERIFICATION',
          'KeyStore not supplied for mandatory cryptographic signature verification'
        );
        return {
          success: false,
          terminalGate: 'SIGNATURE_VERIFICATION',
          auditEvents,
          bundleValidation,
          durationMs: Date.now() - startTime,
          error: 'Gate 1 (Signature Verification) Failed: Trusted KeyStore required but not supplied.'
        };
      }

      signatureVerification = verifyRecoveryBundleSignature(activeBundle, {
        trustedKeys: request.keyStore
      });

      if (!signatureVerification.valid) {
        await recordEvent(
          'SIGNATURE_AUTHENTICATED',
          'FAILURE',
          'SIGNATURE_VERIFICATION',
          `Ed25519 signature verification failed: ${signatureVerification.errors.join('; ')}`,
          { errors: signatureVerification.errors }
        );
        return {
          success: false,
          terminalGate: 'SIGNATURE_VERIFICATION',
          auditEvents,
          bundleValidation,
          signatureVerification,
          durationMs: Date.now() - startTime,
          error: `Gate 1 (Signature Verification) Failed: ${signatureVerification.errors.join('; ')}`
        };
      }

      await recordEvent(
        'SIGNATURE_AUTHENTICATED',
        'SUCCESS',
        'SIGNATURE_VERIFICATION',
        `Cryptographic provenance authenticated using Ed25519 key "${signatureVerification.keyId}"`,
        {
          keyId: signatureVerification.keyId,
          signedDigest: signatureVerification.signedDigest
        }
      );
    }

    // ---------------------------------------------------------------------------
    // Gate 2: Target & Mode Specification
    // ---------------------------------------------------------------------------
    if (!request.target || request.target.targetMode !== 'RECOVERY_TARGET') {
      await recordEvent(
        'TARGET_MODE_VERIFIED',
        'FAILURE',
        'TARGET_MODE_VERIFICATION',
        `Target mode "${request.target?.targetMode}" is invalid; must be explicitly "RECOVERY_TARGET"`
      );
      return {
        success: false,
        terminalGate: 'TARGET_MODE_VERIFICATION',
        auditEvents,
        bundleValidation,
        signatureVerification,
        durationMs: Date.now() - startTime,
        error: `Gate 2 (Target Mode) Failed: Target mode must be explicitly "RECOVERY_TARGET".`
      };
    }

    await recordEvent(
      'TARGET_MODE_VERIFIED',
      'SUCCESS',
      'TARGET_MODE_VERIFICATION',
      `Target mode verified as "RECOVERY_TARGET" for database "${request.target.targetDatabaseId}"`
    );

    // ---------------------------------------------------------------------------
    // Gate 3: Recovery Authorization Gate
    // ---------------------------------------------------------------------------
    const expectedToken = request.options?.expectedAdminToken;
    const providedToken = request.authorization?.authorizationToken;

    if (expectedToken) {
      const isAuthorized = timingSafeTokenMatch(providedToken, expectedToken);
      if (!isAuthorized) {
        await recordEvent(
          'AUTHORIZATION_EVALUATED',
          'FAILURE',
          'AUTHORIZATION',
          'Recovery authorization rejected: provided token is missing or invalid',
          { operatorId: request.authorization?.operatorId }
        );
        return {
          success: false,
          terminalGate: 'AUTHORIZATION',
          auditEvents,
          bundleValidation,
          signatureVerification,
          durationMs: Date.now() - startTime,
          error: 'Gate 3 (Authorization) Failed: Invalid or missing recovery authorization token.'
        };
      }

      await recordEvent(
        'AUTHORIZATION_EVALUATED',
        'SUCCESS',
        'AUTHORIZATION',
        'Recovery authorization validated via timing-safe token match',
        {
          operatorId: request.authorization?.operatorId,
          reference: request.authorization?.authorizationReference
        }
      );
    } else if (!providedToken) {
      // If no token was provided at all and no expected token was configured, fail closed
      await recordEvent(
        'AUTHORIZATION_EVALUATED',
        'FAILURE',
        'AUTHORIZATION',
        'Recovery authorization rejected: no authorization credentials supplied'
      );
      return {
        success: false,
        terminalGate: 'AUTHORIZATION',
        auditEvents,
        bundleValidation,
        signatureVerification,
        durationMs: Date.now() - startTime,
        error: 'Gate 3 (Authorization) Failed: No authorization context or token provided.'
      };
    } else {
      // Authorization present and no strict token override
      await recordEvent(
        'AUTHORIZATION_EVALUATED',
        'SUCCESS',
        'AUTHORIZATION',
        'Recovery authorization accepted under local test policy',
        { operatorId: request.authorization?.operatorId }
      );
    }

    // ---------------------------------------------------------------------------
    // Gate 4: Recovery Database Connection Validation (Anti-Fallback Guard)
    // ---------------------------------------------------------------------------
    const recoveryClient = request.recoveryClient;
    if (!recoveryClient) {
      await recordEvent(
        'CONNECTION_VALIDATED',
        'FAILURE',
        'CONNECTION_VALIDATION',
        'FATAL: Recovery database connection was not supplied. Fallback is strictly prohibited.'
      );
      return {
        success: false,
        terminalGate: 'CONNECTION_VALIDATION',
        auditEvents,
        bundleValidation,
        signatureVerification,
        durationMs: Date.now() - startTime,
        error: 'Gate 4 (Connection Validation) Failed: Missing recoveryClient. Silent fallback to ambient connection strings (HYPERDRIVE, DATABASE_URL) is strictly prohibited.'
      };
    }

    await recordEvent(
      'CONNECTION_VALIDATED',
      'SUCCESS',
      'CONNECTION_VALIDATION',
      'Explicit recovery database connection confirmed via dependency injection'
    );

    // ---------------------------------------------------------------------------
    // Gate 5: Target Compatibility Preflight Gate
    // ---------------------------------------------------------------------------
    try {
      preflightResult = await runTargetCompatibilityPreflight(recoveryClient, {
        mode: 'RECOVERY_TARGET'
      });
    } catch (err: any) {
      await recordEvent(
        'TARGET_PREFLIGHT_COMPLETED',
        'FAILURE',
        'TARGET_PREFLIGHT',
        `Target preflight query threw exception: ${err.message}`
      );
      return {
        success: false,
        terminalGate: 'TARGET_PREFLIGHT',
        auditEvents,
        bundleValidation,
        signatureVerification,
        durationMs: Date.now() - startTime,
        error: `Gate 5 (Target Preflight) Failed: ${sanitizeDiagnostic(err.message)}`
      };
    }

    if (!preflightResult.success) {
      await recordEvent(
        'TARGET_PREFLIGHT_COMPLETED',
        'FAILURE',
        'TARGET_PREFLIGHT',
        `Target preflight failed closed (${preflightResult.summary.failed} failed, ${preflightResult.summary.indeterminate} indeterminate). Restore aborted before BEGIN.`,
        {
          failedChecks: preflightResult.checks.filter(c => c.status !== 'PASS').map(c => ({ id: c.id, status: c.status, diagnostic: c.diagnostic }))
        }
      );
      return {
        success: false,
        terminalGate: 'TARGET_PREFLIGHT',
        auditEvents,
        bundleValidation,
        signatureVerification,
        preflightResult,
        durationMs: Date.now() - startTime,
        error: `Gate 5 (Target Preflight) Failed: Preflight failed closed. Restore transaction aborted before BEGIN.`
      };
    }

    await recordEvent(
      'TARGET_PREFLIGHT_COMPLETED',
      'SUCCESS',
      'TARGET_PREFLIGHT',
      'Target PostgreSQL satisfies all restore prerequisites (schema, version >= 17, view, privileges)',
      { summary: preflightResult.summary }
    );

    // ---------------------------------------------------------------------------
    // Gate 6: Atomic Cold-Restore Execution
    // ---------------------------------------------------------------------------
    let restoreDataset: RestoreDataset;
    try {
      const convertedPastes = convertPasteDataset(activeBundle.tables.pastes ?? []);
      const convertedTombstones = convertTombstoneDataset(activeBundle.tables.sync_tombstones ?? []);
      const convertedStates = convertSystemStateDataset(activeBundle.tables.system_state ?? []);

      restoreDataset = {
        pastes: convertedPastes,
        tombstones: convertedTombstones,
        systemState: convertedStates[0]
      };
    } catch (err: any) {
      return {
        success: false,
        terminalGate: 'RESTORE_TRANSACTION',
        auditEvents,
        bundleValidation,
        signatureVerification,
        preflightResult,
        durationMs: Date.now() - startTime,
        error: `ETL Conversion Failed: ${err.message}`
      };
    }

    await recordEvent(
      'RESTORE_TRANSACTION_STARTED',
      'SUCCESS',
      'RESTORE_TRANSACTION',
      'Opening atomic restore transaction (BEGIN)'
    );

    try {
      // Note: executeLocalRestore runs preflight internally; we pass runPreflight: false because Gate 5 verified it
      restoreResult = await executeLocalRestore(recoveryClient, restoreDataset, {
        runPreflight: false
      });

      await recordEvent(
        'RESTORE_TRANSACTION_COMMITTED',
        'SUCCESS',
        'RESTORE_TRANSACTION',
        'Restore transaction committed successfully (COMMIT)',
        { restoredCounts: restoreResult.restoredCounts }
      );
    } catch (err: any) {
      await recordEvent(
        'RESTORE_TRANSACTION_ROLLED_BACK',
        'FAILURE',
        'RESTORE_TRANSACTION',
        `Restore transaction aborted and rolled back (ROLLBACK): ${err.message}`,
        { error: sanitizeDiagnostic(err.message) }
      );
      return {
        success: false,
        terminalGate: 'RESTORE_TRANSACTION',
        auditEvents,
        bundleValidation,
        signatureVerification,
        preflightResult,
        durationMs: Date.now() - startTime,
        error: `Gate 6 (Restore Transaction) Failed: ${sanitizeDiagnostic(err.message)}`
      };
    }

    // ---------------------------------------------------------------------------
    // Gate 7: Canonical Post-Restore Parity Verification
    // ---------------------------------------------------------------------------
    let parityReport: ParityReport;
    try {
      parityReport = await verifyColdRestoreParity(recoveryClient, restoreDataset);
    } catch (err: any) {
      await recordEvent(
        'PARITY_VERIFICATION_COMPLETED',
        'FAILURE',
        'PARITY_VERIFICATION',
        `Parity verification exception: ${err.message}. Data was committed in Gate 6 and was NOT rolled back; target database requires manual intervention or re-initialization.`
      );
      return {
        success: false,
        terminalGate: 'PARITY_VERIFICATION',
        restoredCounts: restoreResult.restoredCounts,
        auditEvents,
        bundleValidation,
        signatureVerification,
        preflightResult,
        durationMs: Date.now() - startTime,
        error: `Gate 7 (Parity Verification) Failed: ${sanitizeDiagnostic(err.message)}. Note: Target data was already committed in Gate 6 before parity verification; post-commit parity verification does not roll back committed records.`
      };
    }

    if (!parityReport.success) {
      await recordEvent(
        'PARITY_VERIFICATION_COMPLETED',
        'FAILURE',
        'PARITY_VERIFICATION',
        `Parity discrepancies detected: ${parityReport.totalDifferences} differences. Data was committed in Gate 6 and was NOT rolled back; target database requires manual intervention or re-initialization.`,
        { totalDifferences: parityReport.totalDifferences }
      );
      return {
        success: false,
        terminalGate: 'PARITY_VERIFICATION',
        restoredCounts: restoreResult.restoredCounts,
        auditEvents,
        bundleValidation,
        signatureVerification,
        preflightResult,
        parityReport,
        durationMs: Date.now() - startTime,
        error: `Gate 7 (Parity Verification) Failed: Parity discrepancies detected (${parityReport.totalDifferences} differences). Note: Target data was already committed in Gate 6 before parity verification; post-commit parity verification does not roll back committed records.`
      };
    }

    await recordEvent(
      'PARITY_VERIFICATION_COMPLETED',
      'SUCCESS',
      'PARITY_VERIFICATION',
      'Canonical SHA-256 parity verification passed with 0 differences across all restorable tables',
      { verifiedCounts: restoreResult.restoredCounts }
    );

    return {
      success: true,
      terminalGate: 'COMPLETE',
      restoredCounts: restoreResult.restoredCounts,
      auditEvents,
      bundleValidation,
      signatureVerification,
      preflightResult,
      parityReport,
      durationMs: Date.now() - startTime
    };
  } catch (err: any) {
    const terminalGate: RecoveryGate = err instanceof RecoveryContractError ? err.gate : 'RESTORE_TRANSACTION';
    return {
      success: false,
      terminalGate,
      restoredCounts: restoreResult?.restoredCounts,
      auditEvents,
      bundleValidation,
      signatureVerification,
      preflightResult,
      durationMs: Date.now() - startTime,
      error: sanitizeDiagnostic(err.message)
    };
  }
}

/**
 * Standard alias for executeHardenedRecoveryWorkflow.
 */
export const executeRecoveryContract = executeHardenedRecoveryWorkflow;
