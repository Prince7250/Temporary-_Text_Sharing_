const http = require('https');

function request(url, options = {}, data = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const BASE_URL = 'https://pastedrop-staging.princeagrawal7250.workers.dev';

async function waitForState(pasteId, expectedD1Views, expectedPgViews, maxRetries = 10) {
  for (let i = 0; i < maxRetries; i++) {
    const res = await request(`${BASE_URL}/api/dr/test-integration-pg?id=${pasteId}`);
    const state = JSON.parse(res.body);
    const d1Views = state.d1Paste?.views_remaining;
    const pgViews = state.pgPaste?.views_remaining;
    
    if (d1Views === expectedD1Views && pgViews === expectedPgViews) {
      return state;
    }
    
    // Check if both are deleted
    if (expectedD1Views === 'deleted' && state.d1Paste === null && state.pgPaste === null) {
      return state;
    }
    
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Timeout waiting for state. Expected D1: ${expectedD1Views}, PG: ${expectedPgViews}`);
}

async function main() {
  console.log("1. Creating paste with view limit 1...");
  const expDate = new Date();
  expDate.setHours(expDate.getHours() + 1);
  let res = await request(`${BASE_URL}/api/pastes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, JSON.stringify({
    content: "Integration test paste",
    viewLimit: 1,
    expiration: "1h"
  }));
  
  if (res.status !== 200 && res.status !== 201) throw new Error(`Create failed: ${res.status} ${res.body}`);
  const pasteId = JSON.parse(res.body).id;
  console.log(`Created paste ${pasteId}`);

  console.log("Waiting for PG to sync creation (expected views: 1)...");
  let state = await waitForState(pasteId, 1, 1);
  console.log("Synced! PG Paste ID:", state.pgPaste.id);

  console.log("\n2. Exhausting view (Fetching paste)...");
  res = await request(`${BASE_URL}/api/pastes/${pasteId}`);
  console.log(`Fetch 1 status: ${res.status}`);

  console.log("Waiting for PG to sync deletion (expected views: deleted)...");
  state = await waitForState(pasteId, 'deleted', 'deleted');
  
  console.log("Synced! D1 Tombstones:", state.tombstones?.d1.length);
  console.log("PG Tombstones:", state.tombstones?.pg.length);
  console.log("Final Outbox states:", state.outbox.map(o => o.status));

  console.log("\nSUCCESS! End-to-end replication validated.");
}
main().catch(console.error);
