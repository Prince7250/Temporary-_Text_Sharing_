with open('worker/index.ts', 'r') as f:
    content = f.read()

import re

replacement_scheduled = """  async scheduled(controller: any, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const deleted = await cleanupExpired(env);
      console.log(`Cleanup: deleted ${deleted} expired paste(s).`);
    } catch (error) {
      console.error('Cleanup failed:', error);
    }

    try {
      const { runReconciliation } = await import('./services/reconciliation-service');
      const stats = await runReconciliation(env);
      console.log(`Reconciliation stats:`, stats);
    } catch (error) {
      console.error('Reconciliation failed:', error);
    }

    try {
      const { runOutboxSweeper } = await import('./services/outbox-sweeper');
      await runOutboxSweeper(env);
    } catch (error) {
      console.error('Outbox sweeper failed:', error);
    }
  },"""

content = re.sub(r"\s+async scheduled\([^\)]+\): Promise<void> \{.*?\s*\},(?=\s+async queue)", "\n" + replacement_scheduled + "\n", content, flags=re.DOTALL)

with open('worker/index.ts', 'w') as f:
    f.write(content)
