const fs = require('fs');
let c = fs.readFileSync('worker/db/d1.ts', 'utf8');
c = c.replace('  async syncForceUpsert', `  private async assertNotFenced(expectedEpoch: number): Promise<void> {
    const state = await this.getAuthorityState();
    if (!state) throw new Error('D1 authority state unavailable');
    if (state.epoch !== expectedEpoch || state.status !== 'STANDBY') {
      throw new Error(\`Fenced: D1 state changed to epoch \${state.epoch}, status \${state.status} during operation.\`);
    }
  }

  async syncForceUpsert`);
fs.writeFileSync('worker/db/d1.ts', c);
