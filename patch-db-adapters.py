import re

with open('worker/__tests__/db-adapters.test.ts', 'r') as f:
    content = f.read()

content = content.replace("import { getDatabase } from '../db/manager';", "import { getActiveDatabase } from '../db/manager';")

new_manager_tests = """  describe('Database Manager (Authority-Aware)', () => {
    it('should select PostgresAdapter when authority state demands POSTGRES', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {}, HYPERDRIVE: { connectionString: 'postgres://fake' } } as unknown as Env;
      const { db, expectedEpoch } = await getActiveDatabase(env);
      expect(db).toBeInstanceOf(PostgresAdapter);
      expect(expectedEpoch).toBe(5);
    });

    it('should select D1Adapter when authority state demands D1', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 4, primary_db: 'D1', status: 'PRIMARY', id: 1, updated_at: 1 });
      const env = { DB: {}, HYPERDRIVE: { connectionString: 'postgres://fake' } } as unknown as Env;
      const { db, expectedEpoch } = await getActiveDatabase(env);
      expect(db).toBeInstanceOf(D1Adapter);
      expect(expectedEpoch).toBe(4);
    });

    it('should throw if D1 reports it is primary but its status is not PRIMARY', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 4, primary_db: 'D1', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Service temporarily unavailable');
    });

    it('should throw an error in production if authority demands POSTGRES but HYPERDRIVE is missing', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { ENVIRONMENT: 'production', DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Production database configuration (HYPERDRIVE) is missing.');
    });

    it('should throw if authority state demands POSTGRES but HYPERDRIVE is missing (non-prod)', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Service temporarily unavailable due to database maintenance or failover.');
    });
  });"""

content = re.sub(r"  describe\('Database Manager', \(\) => \{.*?\n  \}\);\n", new_manager_tests + "\n", content, flags=re.DOTALL)

with open('worker/__tests__/db-adapters.test.ts', 'w') as f:
    f.write(content)
