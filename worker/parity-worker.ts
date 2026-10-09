import { verifyParity } from '../scripts/dr/verify-parity';

// Simple in-memory rate limiting (max 500 requests per worker isolate)
let requestCount = 0;
export const resetCounter = () => { requestCount = 0; };

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    requestCount++;
    
    const headers = new Headers();
    headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    headers.set('Content-Type', 'application/json');

    if (requestCount > 500) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), { status: 429, headers });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers });
    }

    const url = new URL(request.url);
    if (url.pathname !== '/verify-parity') {
      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers });
    }

    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !env.ADMIN_TOKEN) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers });
    }
    
    // Strict constant-time comparison using bitwise XOR over the hashed buffer
    const encoder = new TextEncoder();
    const provided = await crypto.subtle.digest('SHA-256', encoder.encode(authHeader));
    const expected = await crypto.subtle.digest('SHA-256', encoder.encode(`Bearer ${env.ADMIN_TOKEN}`));
    
    const providedView = new Uint8Array(provided);
    const expectedView = new Uint8Array(expected);
    
    let isDifferent = 0;
    for (let i = 0; i < expectedView.length; i++) {
      isDifferent |= providedView[i] ^ expectedView[i];
    }

    if (isDifferent !== 0) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers });
    }
    
    // Ignore any request body or arbitrary SQL injected. We only execute the fixed hardcoded function.
    try {
      if (!env.DB) throw new Error("Missing D1 Binding");
      if (!env.HYPERDRIVE_RO) throw new Error("Missing Read-Only Hyperdrive Binding");

      const pgUrl = env.HYPERDRIVE_RO.connectionString;
      const result = await verifyParity(env.DB, pgUrl);

      return new Response(JSON.stringify({
        status: result.success ? 'PARITY SUCCESS' : 'PARITY FAILED',
        metrics: result.metrics,
        timestamp: Date.now()
      }), { status: result.success ? 200 : 500, headers });
      
    } catch (error: any) {
      // Return a safe sanitized error message (no stack traces or credential dumps)
      return new Response(JSON.stringify({
        status: 'VERIFICATION ERROR',
        error: error.message || 'Unknown error during verification',
        timestamp: Date.now()
      }), { status: 500, headers });
    }
  }
};
