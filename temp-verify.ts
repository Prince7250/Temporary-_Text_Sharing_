import { verifyParity } from './scripts/dr/verify-parity';

export default {
  async fetch(req: any, env: any) {
    if (!env.DB) throw new Error("Missing D1 Binding");
    if (!env.HYPERDRIVE) throw new Error("Missing Hyperdrive Binding");
    
    // Natively injects the Hyperdrive connection string safely
    const pgUrl = env.HYPERDRIVE.connectionString;
    const result = await verifyParity(env.DB, pgUrl);
    
    // Explicit non-zero exit simulation on failure
    if (!result.success) {
      console.error("PARITY FAILED:", JSON.stringify(result.metrics));
      return new Response("PARITY FAILED", { status: 500 });
    }
    return new Response("PARITY SUCCESS");
  }
}
