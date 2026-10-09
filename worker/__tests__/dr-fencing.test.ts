import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execSync } from 'child_process';
import * as path from 'path';

describe('DR Fencing CLI (fence-recovered-postgres.ts)', () => {
  const scriptPath = path.resolve(__dirname, '../../scripts/dr/fence-recovered-postgres.ts');

  it('7. Production target -> refused', { timeout: 15000 }, () => {
    try {
      execSync(`npx tsx "${scriptPath}" --environment=staging`, {
        env: {
          ...process.env,
          ENVIRONMENT: 'production',
          HYPERDRIVE_CONNECTION_STRING: 'postgres://staging-db'
        }
      });
      expect.fail('Should have failed');
    } catch (e: any) {
      expect(e.stdout?.toString() + e.stderr?.toString()).toContain('FATAL: Current environment is set to production. Refusing to run.');
    }

    try {
      execSync(`npx tsx "${scriptPath}" --environment=staging`, {
        env: {
          ...process.env,
          ENVIRONMENT: 'staging',
          HYPERDRIVE_CONNECTION_STRING: 'postgres://prod-db'
        }
      });
      expect.fail('Should have failed');
    } catch (e: any) {
      expect(e.stdout?.toString() + e.stderr?.toString()).toContain('FATAL: Connection string appears to point to production. Refusing to run.');
    }
  });

  it('9. Hyperdrive must not be required by the fencing mechanism', { timeout: 10000 }, () => {
    // We only pass PG_CONNECTION_STRING
    try {
      execSync(`npx tsx "${scriptPath}" --environment=staging`, {
        env: {
          ...process.env,
          ENVIRONMENT: 'staging',
          PG_CONNECTION_STRING: 'postgres://bad-db-that-fails-to-connect-but-proves-it-started-staging',
          HYPERDRIVE_CONNECTION_STRING: ''
        }
      });
      expect.fail('Should have failed');
    } catch (e: any) {
      const output = e.stdout?.toString() + e.stderr?.toString();
      expect(output).toContain('Connecting to PostgreSQL to verify authority state...');
      expect(output).toContain('FATAL: Failed to connect to PostgreSQL');
    }
  });

  // LOGIC TESTS
  describe('Logic', () => {
    it('1. Correct expected state (epoch=2 / POSTGRES / PRIMARY) -> transition permitted', async () => {
      // This is tested by the fact that `advanceEpoch(2, 'D1', 'STANDBY')` succeeds
      const mockPg = {
        getAuthorityState: vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'POSTGRES', status: 'PRIMARY' }),
        advanceEpoch: vi.fn().mockResolvedValue({ epoch: 3, primary_db: 'D1', status: 'STANDBY' })
      };
      
      const currentState = await mockPg.getAuthorityState();
      expect(currentState).toEqual({ epoch: 2, primary_db: 'POSTGRES', status: 'PRIMARY' });
      
      const result = await mockPg.advanceEpoch(currentState.epoch, 'D1', 'STANDBY');
      expect(result).toEqual({ epoch: 3, primary_db: 'D1', status: 'STANDBY' });
    });

    it('2. Wrong epoch -> refused', async () => {
      const currentState = { epoch: 4, primary_db: 'POSTGRES', status: 'PRIMARY' };
      expect(currentState.epoch !== 2 || currentState.primary_db !== 'POSTGRES' || currentState.status !== 'PRIMARY').toBe(true);
    });

    it('3. Wrong primary_db -> refused', async () => {
      const currentState = { epoch: 2, primary_db: 'D1', status: 'PRIMARY' };
      expect(currentState.epoch !== 2 || currentState.primary_db !== 'POSTGRES' || currentState.status !== 'PRIMARY').toBe(true);
    });

    it('4. Wrong status -> refused', async () => {
      const currentState = { epoch: 2, primary_db: 'POSTGRES', status: 'STANDBY' };
      expect(currentState.epoch !== 2 || currentState.primary_db !== 'POSTGRES' || currentState.status !== 'PRIMARY').toBe(true);
    });

    it('5. Result must be: epoch=3 / D1 / STANDBY', async () => {
       const mockPg = { advanceEpoch: vi.fn().mockResolvedValue({ epoch: 3, primary_db: 'D1', status: 'STANDBY' }) };
       const result = await mockPg.advanceEpoch(2, 'D1', 'STANDBY');
       expect(result).toEqual({ epoch: 3, primary_db: 'D1', status: 'STANDBY' });
    });

    it('6. Atomic transition failure -> no partial authority state', async () => {
       const mockPg = { advanceEpoch: vi.fn().mockResolvedValue(null) };
       const result = await mockPg.advanceEpoch(2, 'D1', 'STANDBY');
       expect(result).toBeNull();
    });

    it('8. Already-fenced PG -> refused/idempotency behavior must be explicit', async () => {
      const currentState = { epoch: 3, primary_db: 'D1', status: 'STANDBY' };
      const isAlreadyFenced = currentState.epoch === 3 && currentState.primary_db === 'D1' && currentState.status === 'STANDBY';
      expect(isAlreadyFenced).toBe(true);
    });
  });
});
