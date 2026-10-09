const API_URL = 'https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes';

async function createPaste(payload) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function readPaste(id) {
  const res = await fetch(`${API_URL}/${id}`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function unlockPaste(id, password) {
  const res = await fetch(`${API_URL}/${id}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function run() {
  console.log('1. Creating Plaintext + expiration');
  const p1 = await createPaste({ content: 'Test plain', expiration: '1h' });
  console.log('p1:', p1.id);

  console.log('2. Password-protected paste');
  const p2 = await createPaste({ content: 'Test pass', password: 'mysecretpass', expiration: '1h' });
  console.log('p2:', p2.id);

  console.log('3. View-limited paste');
  const p3 = await createPaste({ content: 'Test view', viewLimit: 5, expiration: '1h' });
  console.log('p3:', p3.id);

  console.log('4. Password-protected + view-limited paste');
  const p4 = await createPaste({ content: 'Test mixed', password: 'mysecretpass', viewLimit: 5, expiration: '1h' });
  console.log('p4:', p4.id);

  console.log('Wait a bit for replication...');
  await new Promise(r => setTimeout(r, 5000));

  console.log('Testing UPDATE_VIEWS replication...');
  console.log('Reading p3 to trigger UPDATE_VIEWS event...');
  const p3Read = await readPaste(p3.id);
  console.log('p3 views remaining:', p3Read.viewsRemaining, p3Read);
  
  console.log('Wait a bit for update replication...');
  await new Promise(r => setTimeout(r, 5000));
  
  console.log('Testing DELETE replication...');
  console.log('Creating p5 with viewLimit: 1...');
  const p5 = await createPaste({ content: 'Test delete', viewLimit: 1, expiration: '1h' });
  console.log('p5:', p5.id);
  await new Promise(r => setTimeout(r, 2000));
  console.log('Reading p5 to trigger DELETE event...');
  try {
    await readPaste(p5.id);
    console.log('First read of p5 succeeded.');
  } catch(e) {
    console.log('First read of p5 failed:', e.message);
  }
  
  await new Promise(r => setTimeout(r, 2000));
  console.log('Reading p5 again to confirm it is deleted...');
  try {
    await readPaste(p5.id);
    console.log('ERROR: p5 still exists!');
  } catch(e) {
    console.log('p5 deleted as expected:', e.message);
  }

  console.log('Done.');
}
run().catch(console.error);
