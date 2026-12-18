/**
 * Txtli Disaster Recovery — Recovery Drill & Failure Simulation Module
 * 
 * Implements a comprehensive, deterministic local recovery drill that exercises the
 * cold-restore pipeline under realistic failure conditions, verifies transactional
 * rollback integrity, supports clean retries without TRUNCATE, and produces a
 * sanitized, structured disaster-recovery audit report.
 * 
 * Safety & Architecture Invariants:
 * - Cloudflare D1 remains Primary, Epoch 1.
 * - Supabase PostgreSQL remains strictly read-only Standby, Epoch 1.
 * - Synthetic fixtures and disposable in-memory SQLite/PGlite databases only.
 * - Zero production connections, zero cloud APIs, zero deployments or failover.
 * - sync_outbox is strictly excluded from cold-restore.
 * - Complete fail-closed pre-restore validation prior to any target DB initialization.
 * - Overall status is PASSED if and only if validation, restoration, parity, and cleanup all pass.
 */

import { PGlite } from '@electric-sql/pglite';
import {
  RawSqlitePaste,
  RawSqliteTombstone,
  RawSqliteSystemState,
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset
} from './cold-restore-etl';
import {
  executeLocalRestore,
  RestoreDatabaseClient,
  RestoreDataset,
  RestoreResult
} from './cold-restore-engine';
import {
  verifyColdRestoreParity,
  ParityReport
} from './cold-restore-parity';
import {
  validateRecoveryManifest,
  updateManifestStatus,
  RecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from './cold-restore-manifest';
import {
  RecoveryBundle,
  BundleValidationResult,
  ValidateBundleOptions,
  exportRecoveryBundle,
  validateRecoveryBundle
} from './cold-restore-bundle';
import {
  initializePostgresTargetSchema,
  createRealisticSyntheticSnapshot,
  RawSqliteSnapshot
} from './cold-restore-workflow';

export type PhaseStatus = 'PASSED' | 'FAILED' | 'SKIPPED';
export type CleanupStatus = 'CLEANED' | 'FAILED' | 'SKIPPED';
export type OverallDrillResult = 'PASSED' | 'FAILED';

export interface DrillPhaseResult {
  status: PhaseStatus;
  durationMs: number;
  error?: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export interface DrillFailure {
  phase: string;
  code: string;
  message: string;
}

export interface RecoveryDrillReport {
  drillId: string;
  snapshotId: string;
  sourceSchemaVersion: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  overallResult: OverallDrillResult;

  // Primary Phase Statuses
  validationStatus: PhaseStatus;
  restoreStatus: PhaseStatus;
  parityStatus: PhaseStatus;
  cleanupStatus: CleanupStatus;

  // Detailed Phase Breakdown
  phases: {
    bundleValidation: DrillPhaseResult;
    manifestValidation: DrillPhaseResult;
    etlConversion: DrillPhaseResult;
    restoreExecution: DrillPhaseResult;
    parityVerification: DrillPhaseResult;
    resourceCleanup: {
      status: CleanupStatus;
      durationMs: number;
      error?: string;
      cleanedResources: string[];
    };
  };

  // Metrics & Parity
  restoredCounts: {
    pastes: number;
    sync_tombstones: number;
    system_state: number;
  };
  parityDiscrepancies: {
    totalDifferences: number;
    missingInTarget: string[];
    unexpectedInTarget: string[];
    changedFields: unknown[];
  };

  // Categorized sanitized failure logs
  failures: DrillFailure[];
}

export interface FaultInjectionConfig {
  /** Throws error after N insert queries have executed inside the transaction */
  failAfterInsertCount?: number;
  /** Throws error if query matches specified regex pattern */
  failOnSqlPattern?: RegExp;
  /** Custom error message */
  errorMessage?: string;
}

/**
 * Test-only database wrapper to inject controlled faults during transaction execution.
 * Does not modify production database interfaces or runtime code.
 */
export class FaultInjectingDatabaseClient implements RestoreDatabaseClient {
  private insertCount = 0;

  constructor(
    private readonly inner: RestoreDatabaseClient,
    private readonly fault: FaultInjectionConfig
  ) {}

  async query<T = any>(query: string, params?: unknown[]): Promise<{ rows: T[] }> {
    if (this.fault.failOnSqlPattern && this.fault.failOnSqlPattern.test(query)) {
      throw new Error(this.fault.errorMessage ?? `Fault injected matching pattern ${this.fault.failOnSqlPattern}`);
    }

    if (/^\s*INSERT\s+INTO\s+/i.test(query)) {
      this.insertCount++;
      if (this.fault.failAfterInsertCount !== undefined && this.insertCount >= this.fault.failAfterInsertCount) {
        throw new Error(this.fault.errorMessage ?? `Fault injected after ${this.insertCount} insert queries`);
      }
    }

    return this.inner.query<T>(query, params);
  }

  async exec(sql: string): Promise<any> {
    if (this.fault.failOnSqlPattern && this.fault.failOnSqlPattern.test(sql)) {
      throw new Error(this.fault.errorMessage ?? `Fault injected on exec matching pattern ${this.fault.failOnSqlPattern}`);
    }
    if (this.inner.exec) {
      return this.inner.exec(sql);
    }
    return this.inner.query(sql);
  }

  getExecutedInsertCount(): number {
    return this.insertCount;
  }
}

export interface RecoveryDrillOptions {
  drillId?: string;
  snapshotId?: string;
  sourceSchemaVersion?: number;
  startedAt?: string;
  completedAt?: string;
  clock?: () => string;
  sourceSnapshot?: RawSqliteSnapshot;
  bundleInput?: string | Buffer | RecoveryBundle;
  bundleValidationOptions?: ValidateBundleOptions;
  targetPg?: PGlite;
  initializeSchema?: boolean;
  faultInjection?: FaultInjectionConfig;
  expectedSnapshotId?: string;
  /** Custom mutator executed after restore and before parity to simulate target divergence */
  mutateTargetBeforeParity?: (db: RestoreDatabaseClient) => Promise<void>;
  /** Optional SQLite connection to clean up */
  sqliteDb?: { close: () => void };
}

/**
 * Sanitizes error messages to remove credentials, connection strings, or sensitive tokens.
 */
export function sanitizeErrorMessage(msg: string): string {
  if (!msg) return msg;
  return msg
    .replace(/postgres:\/\/[^@\s]+@/gi, 'postgres://[REDACTED]@')
    .replace(/(password|token|secret|key)=[^\s&;]+/gi, '$1=[REDACTED]');
}

/**
 * Orchestrates an end-to-end local disaster recovery drill.
 */
export async function runRecoveryDrill(
  options?: RecoveryDrillOptions
): Promise<RecoveryDrillReport> {
  const startTimestamp = options?.startedAt ?? (options?.clock ? options.clock() : new Date().toISOString());
  const startTimeMs = Date.now();

  const drillId = options?.drillId ?? `drill_${Date.now()}`;
  let snapshotId = options?.snapshotId ?? 'snap_synthetic_epoch1';
  let sourceSchemaVersion = options?.sourceSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION;

  const cleanedResources: string[] = [];
  const failures: DrillFailure[] = [];

  const emptyCounts = { pastes: 0, sync_tombstones: 0, system_state: 0 };
  let restoredCounts = { ...emptyCounts };
  let parityDiscrepancies = {
    totalDifferences: 0,
    missingInTarget: [] as string[],
    unexpectedInTarget: [] as string[],
    changedFields: [] as unknown[]
  };

  let validationStatus: PhaseStatus = 'SKIPPED';
  let restoreStatus: PhaseStatus = 'SKIPPED';
  let parityStatus: PhaseStatus = 'SKIPPED';
  let cleanupStatus: CleanupStatus = 'SKIPPED';

  const phases: RecoveryDrillReport['phases'] = {
    bundleValidation: { status: 'SKIPPED', durationMs: 0 },
    manifestValidation: { status: 'SKIPPED', durationMs: 0 },
    etlConversion: { status: 'SKIPPED', durationMs: 0 },
    restoreExecution: { status: 'SKIPPED', durationMs: 0 },
    parityVerification: { status: 'SKIPPED', durationMs: 0 },
    resourceCleanup: { status: 'SKIPPED', durationMs: 0, cleanedResources }
  };

  let targetPg = options?.targetPg;
  let ownsPg = false;
  let activeSnapshot: RawSqliteSnapshot | undefined;
  let activeManifest: RecoveryManifest | undefined;
  let proceed = true;

  try {
    // -------------------------------------------------------------------------
    // Phase 1: Bundle Packaging & Pre-Restore Validation
    // -------------------------------------------------------------------------
    let bundleInput = options?.bundleInput;

    if (!bundleInput) {
      activeSnapshot = options?.sourceSnapshot ?? createRealisticSyntheticSnapshot();
      cleanedResources.push('in-memory synthetic source snapshot');
      try {
        const exported = exportRecoveryBundle(activeSnapshot, {
          snapshotId,
          createdAt: startTimestamp,
          sourceSchemaVersion
        });
        bundleInput = exported.serialized;
      } catch (packErr: any) {
        validationStatus = 'FAILED';
        phases.bundleValidation.status = 'FAILED';
        phases.bundleValidation.error = sanitizeErrorMessage(packErr.message);
        phases.bundleValidation.errorCode = packErr.name === 'EtlValidationError' ? 'MALFORMED_RECORD' : 'BUNDLE_PACKAGING_ERROR';
        failures.push({
          phase: 'BUNDLE_PACKAGING',
          code: phases.bundleValidation.errorCode,
          message: phases.bundleValidation.error
        });
        proceed = false;
      }
    }

    if (proceed) {
      const phase1Start = Date.now();
      const bundleValidation: BundleValidationResult = validateRecoveryBundle(
        bundleInput!,
        options?.bundleValidationOptions
      );
      phases.bundleValidation.durationMs = Date.now() - phase1Start;

      if (!bundleValidation.valid || !bundleValidation.bundle) {
        validationStatus = 'FAILED';
        phases.bundleValidation.status = 'FAILED';
        const mainErr = bundleValidation.errors[0] ?? 'Bundle validation failed';
        phases.bundleValidation.error = sanitizeErrorMessage(mainErr);
        phases.bundleValidation.errorCode = bundleValidation.failures[0]?.category ?? 'BUNDLE_VALIDATION_ERROR';

        for (const f of bundleValidation.failures) {
          failures.push({
            phase: 'BUNDLE_VALIDATION',
            code: f.category,
            message: sanitizeErrorMessage(f.message)
          });
        }
        proceed = false;
      } else {
        phases.bundleValidation.status = 'PASSED';
        const bundle = bundleValidation.bundle;
        snapshotId = bundle.snapshotId;
        sourceSchemaVersion = bundle.sourceSchemaVersion;
        activeSnapshot = bundle.tables;
        activeManifest = bundle.manifest;

        // Phase 1B: Manifest Validation
        const manifestStart = Date.now();
        const manifestRes = validateRecoveryManifest(activeManifest, activeSnapshot, {
          expectedSnapshotId: options?.expectedSnapshotId ?? snapshotId,
          expectedSchemaVersion: sourceSchemaVersion
        });
        phases.manifestValidation.durationMs = Date.now() - manifestStart;

        if (!manifestRes.valid) {
          validationStatus = 'FAILED';
          phases.manifestValidation.status = 'FAILED';
          const mainErr = manifestRes.errors[0] ?? 'Manifest validation failed';
          phases.manifestValidation.error = sanitizeErrorMessage(mainErr);
          phases.manifestValidation.errorCode = manifestRes.failures[0]?.category ?? 'MANIFEST_VALIDATION_ERROR';

          for (const f of manifestRes.failures) {
            failures.push({
              phase: 'MANIFEST_VALIDATION',
              code: f.category,
              message: sanitizeErrorMessage(f.message)
            });
          }
          proceed = false;
        } else {
          phases.manifestValidation.status = 'PASSED';
          validationStatus = 'PASSED';
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 2: Target PostgreSQL Database Initialization
    // -------------------------------------------------------------------------
    // Initialized ONLY after Phase 1 pre-restore validation succeeds
    if (proceed && validationStatus === 'PASSED' && activeSnapshot && activeManifest) {
      if (!targetPg) {
        targetPg = new PGlite();
        ownsPg = true;
        cleanedResources.push('disposable target PGlite database');
      }

      if (options?.initializeSchema !== false) {
        try {
          await initializePostgresTargetSchema(targetPg);
        } catch (schemaErr: any) {
          restoreStatus = 'FAILED';
          phases.restoreExecution.status = 'FAILED';
          phases.restoreExecution.errorCode = 'SCHEMA_INCOMPATIBILITY';
          phases.restoreExecution.error = sanitizeErrorMessage(`Target schema initialization failed: ${schemaErr.message}`);
          failures.push({
            phase: 'SCHEMA_INITIALIZATION',
            code: 'SCHEMA_INCOMPATIBILITY',
            message: phases.restoreExecution.error
          });
          proceed = false;
        }
      }

      if (proceed) {
        // -------------------------------------------------------------------------
        // Phase 3: Pure ETL Conversion
        // -------------------------------------------------------------------------
        const etlStart = Date.now();
        let restoreDataset: RestoreDataset | undefined;

        try {
          const convertedPastes = convertPasteDataset(activeSnapshot.pastes ?? []);
          const convertedTombstones = convertTombstoneDataset(activeSnapshot.sync_tombstones ?? []);
          const convertedStates = convertSystemStateDataset(activeSnapshot.system_state ?? []);

          restoreDataset = {
            pastes: convertedPastes,
            tombstones: convertedTombstones,
            systemState: convertedStates[0]
          };
          phases.etlConversion.status = 'PASSED';
          phases.etlConversion.durationMs = Date.now() - etlStart;
        } catch (etlErr: any) {
          phases.etlConversion.status = 'FAILED';
          phases.etlConversion.durationMs = Date.now() - etlStart;
          phases.etlConversion.error = sanitizeErrorMessage(etlErr.message);
          phases.etlConversion.errorCode = 'ETL_CONVERSION_ERROR';
          failures.push({
            phase: 'ETL_CONVERSION',
            code: 'ETL_CONVERSION_ERROR',
            message: sanitizeErrorMessage(etlErr.message)
          });
          restoreStatus = 'FAILED';
          proceed = false;
        }

        if (proceed && restoreDataset) {
          // -------------------------------------------------------------------------
          // Phase 4: Atomic Local Restore Engine Execution
          // -------------------------------------------------------------------------
          const restoreStart = Date.now();
          let clientToUse: RestoreDatabaseClient = targetPg;

          if (options?.faultInjection) {
            clientToUse = new FaultInjectingDatabaseClient(targetPg, options.faultInjection);
          }

          let restoreResult: RestoreResult | undefined;
          try {
            restoreResult = await executeLocalRestore(clientToUse, restoreDataset);
            phases.restoreExecution.status = 'PASSED';
            phases.restoreExecution.durationMs = Date.now() - restoreStart;
            restoreStatus = 'PASSED';
            restoredCounts = restoreResult.restoredCounts;
            activeManifest = updateManifestStatus(activeManifest, 'APPLIED', 'UNVERIFIED');
          } catch (restoreErr: any) {
            phases.restoreExecution.status = 'FAILED';
            phases.restoreExecution.durationMs = Date.now() - restoreStart;
            phases.restoreExecution.error = sanitizeErrorMessage(restoreErr.message);
            phases.restoreExecution.errorCode = 'RESTORE_EXECUTION_ERROR';
            failures.push({
              phase: 'RESTORE_EXECUTION',
              code: 'RESTORE_EXECUTION_ERROR',
              message: sanitizeErrorMessage(restoreErr.message)
            });
            restoreStatus = 'FAILED';
            activeManifest = updateManifestStatus(activeManifest, 'FAILED', 'FAILED');
            proceed = false;
          }

          if (proceed && restoreStatus === 'PASSED') {
            // -------------------------------------------------------------------------
            // Phase 5: Parity Verification
            // -------------------------------------------------------------------------
            const parityStart = Date.now();

            if (options?.mutateTargetBeforeParity) {
              await options.mutateTargetBeforeParity(targetPg);
            }

            try {
              const parityReport = await verifyColdRestoreParity(targetPg, restoreDataset);
              phases.parityVerification.durationMs = Date.now() - parityStart;

              parityDiscrepancies = {
                totalDifferences: parityReport.totalDifferences,
                missingInTarget: parityReport.tables.pastes.missingInTarget,
                unexpectedInTarget: parityReport.tables.pastes.unexpectedInTarget,
                changedFields: parityReport.tables.pastes.changedFields
              };

              if (!parityReport.success) {
                parityStatus = 'FAILED';
                phases.parityVerification.status = 'FAILED';
                phases.parityVerification.errorCode = 'PARITY_DISCREPANCY';
                phases.parityVerification.error = `Parity verification failed: ${parityReport.totalDifferences} differences detected`;
                failures.push({
                  phase: 'PARITY_VERIFICATION',
                  code: 'PARITY_DISCREPANCY',
                  message: phases.parityVerification.error
                });
                activeManifest = updateManifestStatus(activeManifest, 'APPLIED', 'FAILED');
              } else {
                parityStatus = 'PASSED';
                phases.parityVerification.status = 'PASSED';
                activeManifest = updateManifestStatus(activeManifest, 'APPLIED', 'PASSED');
              }
            } catch (parityErr: any) {
              phases.parityVerification.status = 'FAILED';
              phases.parityVerification.durationMs = Date.now() - parityStart;
              phases.parityVerification.error = sanitizeErrorMessage(parityErr.message);
              phases.parityVerification.errorCode = 'PARITY_EXECUTION_ERROR';
              failures.push({
                phase: 'PARITY_VERIFICATION',
                code: 'PARITY_EXECUTION_ERROR',
                message: sanitizeErrorMessage(parityErr.message)
              });
              parityStatus = 'FAILED';
              activeManifest = updateManifestStatus(activeManifest, 'APPLIED', 'FAILED');
            }
          }
        }
      }
    }
  } catch (unexpectedErr: any) {
    failures.push({
      phase: 'UNEXPECTED_ERROR',
      code: 'UNEXPECTED_EXCEPTION',
      message: sanitizeErrorMessage(unexpectedErr.message)
    });
  } finally {
    // -------------------------------------------------------------------------
    // Phase 6: Resource Cleanup
    // -------------------------------------------------------------------------
    const cleanupStart = Date.now();
    let cleanupFailed = false;
    let cleanupErrMessage: string | undefined;

    try {
      if (ownsPg && targetPg) {
        await targetPg.close();
        cleanedResources.push('closed disposable target PGlite instance');
      }
      if (options?.sqliteDb) {
        options.sqliteDb.close();
        cleanedResources.push('closed in-memory SQLite database');
      }
    } catch (cleanupErr: any) {
      cleanupFailed = true;
      cleanupErrMessage = sanitizeErrorMessage(cleanupErr.message);
      failures.push({
        phase: 'RESOURCE_CLEANUP',
        code: 'CLEANUP_FAILURE',
        message: cleanupErrMessage
      });
    }

    phases.resourceCleanup.durationMs = Date.now() - cleanupStart;
    if (cleanupFailed) {
      cleanupStatus = 'FAILED';
      phases.resourceCleanup.status = 'FAILED';
      phases.resourceCleanup.error = cleanupErrMessage;
    } else {
      cleanupStatus = 'CLEANED';
      phases.resourceCleanup.status = 'CLEANED';
    }
  }

  return finalizeReport();

  function finalizeReport(): RecoveryDrillReport {
    const completedTimestamp = options?.completedAt ?? (options?.clock ? options.clock() : new Date().toISOString());
    const durationMs = Date.now() - startTimeMs;

    // Overall status is PASSED ONLY IF validation, restoration, parity, and cleanup all succeed
    const overallResult: OverallDrillResult =
      validationStatus === 'PASSED' &&
      restoreStatus === 'PASSED' &&
      parityStatus === 'PASSED' &&
      cleanupStatus === 'CLEANED'
        ? 'PASSED'
        : 'FAILED';

    return {
      drillId,
      snapshotId,
      sourceSchemaVersion,
      startedAt: startTimestamp,
      completedAt: completedTimestamp,
      durationMs,
      overallResult,
      validationStatus,
      restoreStatus,
      parityStatus,
      cleanupStatus,
      phases,
      restoredCounts,
      parityDiscrepancies,
      failures
    };
  }
}
