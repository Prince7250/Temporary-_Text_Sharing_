import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { build as buildFrontend } from 'vite';
import { Miniflare } from 'miniflare';
import WebSocket from 'ws';

// The backend, R2 bucket and browser profiles belong only to this loopback run.
const temp = await mkdtemp(join(tmpdir(), 'txtli-browser-'));
const assets = join(temp, 'assets');
await buildFrontend({ build: { outDir: assets } });
const bundle = await build({ entryPoints: ['worker/index.ts'], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'es2022',
  plugins: [{ name: 'offline-postgres', setup(build) {
    build.onResolve({ filter: /^pg$/ }, () => ({ path: 'pg', namespace: 'offline' }));
    build.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({ contents:
      "export class Client { constructor() { throw new Error('No database in browser fixture'); } }" }));
  } }] });
const mf = new Miniflare({ host: '127.0.0.1', port: 0, modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { CHAT_ROOM: 'PrivateChatRoom' }, r2Buckets: ['VOICE_BUCKET'],
  bindings: { PRIVATE_CHAT_ENABLED: 'true' }, assets: { directory: assets, binding: 'ASSETS', routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
    assetConfig: { not_found_handling: 'single-page-application' } } });
let chrome;
let cdp;
try {
  const origin = (await mf.ready).origin;
  const feature = await fetch(origin + '/api/chat/capability');
  assert.equal(feature.headers.get('content-type')?.includes('application/json'), true, 'local capability route');
  chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--no-first-run',
    '--disable-sync', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--user-data-dir=' + join(temp, 'profile')
  ], { windowsHide: true, stdio: ['ignore','ignore','pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome startup timed out')), 15000);
    chrome.stderr.on('data', chunk => {
      const url = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
      if (url) { clearTimeout(timer); resolve(url); }
    });
    chrome.once('error', reject);
  });
  cdp = new WebSocket(endpoint);
  await once(cdp, 'open');
  const calls = new Map();
  let id = 0;
  cdp.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.method === 'Page.javascriptDialogOpening') void call('Page.handleJavaScriptDialog', {accept:true}, msg.sessionId);
    const callback = calls.get(msg.id);
    if (callback) { calls.delete(msg.id); callback(msg); }
  });
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(method + ' timed out')), 15000);
      calls.set(++id, msg => { clearTimeout(timer); msg.error ? reject(new Error(method + ' failed')) : resolve(msg.result); });
      cdp.send(JSON.stringify({ method, params, sessionId, id }));
    });
  }
  async function page(url, fixture = '') {
    const {browserContextId} = await call('Target.createBrowserContext');
    const {targetId} = await call('Target.createTarget', {url:'about:blank', browserContextId});
    const {sessionId} = await call('Target.attachToTarget', {targetId, flatten:true});
    await call('Page.enable', {}, sessionId);
    await call('Page.addScriptToEvaluateOnNewDocument', {source:
      'window.socketCount=0;window.WebSocket=class extends WebSocket{constructor(...args){super(...args); window.lastSocket=this;window.socketCount++}};' + fixture}, sessionId);
    const navigation = await call('Page.navigate', {url}, sessionId);
    assert.equal(navigation.errorText, undefined, navigation.errorText);
    async function evaluate(expression) {
      const r = await call('Runtime.evaluate', {expression, returnByValue:true}, sessionId);
      if (r.exceptionDetails) throw Error('Browser operation failed');
      return r.result.value;
    }
    async function wait(expression, label, timeoutMs = 15000) {
      for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) { if (await evaluate(expression)) return; await delay(100); }
      console.log('Page diagnostics', await evaluate('JSON.stringify({protocol:location.protocol,title:document.title,root:!!document.querySelector("#root"),buttons:document.querySelectorAll("button").length,resources:performance.getEntriesByType("resource").filter(r=>new URL(r.name).origin===location.origin).map(r=>[new URL(r.name).pathname.split("/")[1],r.responseStatus])})'));
      throw Error('Browser timeout: '+label+' (document '+ await evaluate('document.readyState')+', form count '+await evaluate('document.forms.length')+')');
    }
    async function click(label) {
      const match = '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+JSON.stringify(label)+')';
      await wait('!!('+match+')',label);
      await evaluate(match+'.click()');
    }
    async function fill(placeholder,value) {
      const selector = JSON.stringify('[placeholder="'+placeholder+'"]');
      await wait('!!document.querySelector('+selector+')',placeholder);
      await evaluate('(()=>{const el=document.querySelector('+selector+');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,'+JSON.stringify(value)+');el.dispatchEvent(new Event("input",{bubbles:true}))})()');
    }
    const connected = () => wait('document.querySelector("[placeholder^=\'Type an encrypted\']")?.disabled===false','authenticated composer');
    return {evaluate,wait,click,fill,connected};
  }
  console.log('Local Worker and browser ready');
  for (const status of [404, 503]) {
    const disabled = await page(origin, `
      const originalFetch = window.fetch;
      window.fetch = (...args) => String(args[0]).endsWith('/api/chat/capability')
        ? (window.capabilityChecked=true,Promise.resolve(new Response(null,{status:${status}}))) : originalFetch(...args);
    `);
    await disabled.wait('window.capabilityChecked','capability check');
    assert.equal(await disabled.evaluate('[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Create Room")'),false);
  }
  const expiring = await page(origin);
  await expiring.click('Create Room');
  await expiring.fill('e.g. Alex','Expiry fixture');
  await expiring.fill('Minimum 8 characters','local-fixture-only');
  await expiring.evaluate('const duration=document.querySelector("form select");duration.value="5m";duration.dispatchEvent(new Event("change",{bubbles:true}))');
  await expiring.evaluate('document.querySelector("[placeholder=\'e.g. Alex\']").form.requestSubmit()');
  await expiring.click('Enter Chat Room');
  await expiring.connected();
  const expiryUrl = await expiring.evaluate('location.href');
  const creator = await page(origin);
  await creator.click('Create Room');
  await creator.fill('e.g. Alex','Host');
  await creator.fill('Minimum 8 characters','local-fixture-only');
  await creator.evaluate('document.querySelector("[placeholder=\'e.g. Alex\']").form.requestSubmit()');
  await creator.click('Enter Chat Room');
  await creator.connected();
  console.log('PASS actual creator UI authenticated');
  const url = await creator.evaluate('location.href');
  async function guest(name) {
    const tab = await page(url);
    await tab.fill('e.g. Jordan',name);
    await tab.fill('Enter room password','local-fixture-only');
    await tab.evaluate('document.querySelector("form button[type=submit]").click()');
    return tab;
  }
  const oldSession = await page(url, `
    const roomId=location.pathname.split('/').pop();
    sessionStorage.setItem('txtli_chat_session_'+roomId,JSON.stringify({roomId,role:'CREATOR',participantId:'creator'}));
  `);
  await oldSession.wait('!!document.querySelector("[placeholder=\'e.g. Jordan\']")','placeholder session recovery form');
  assert.equal(await oldSession.evaluate('socketCount'),0);
  const first = await guest('First');
  await first.connected();
  const remaining = await guest('Remaining');
  await remaining.connected();
  async function message(sender,recipient,value) {
    await sender.fill('Type an encrypted message...',value);
    await sender.evaluate('document.querySelector("[placeholder^=\'Type an encrypted\']").form.requestSubmit()');
    await recipient.wait('document.body.innerText.includes('+JSON.stringify(value)+')','decrypted message');
  }
  const initialSockets = await creator.evaluate('socketCount');
  await message(creator,remaining,'outgoing fixture');
  await message(remaining,creator,'incoming fixture');
  await delay(1300);
  assert.equal(await creator.evaluate('socketCount'),initialSockets);
  await creator.evaluate('window.supersededSocket=lastSocket; lastSocket.close(1000)');
  await creator.wait('socketCount>'+initialSockets,'reconnect');
  await creator.connected();
  assert.equal(await creator.evaluate('socketCount'),initialSockets+1);
  await creator.evaluate('supersededSocket.dispatchEvent(new CloseEvent("close",{code:4003}))');
  assert.equal(await creator.evaluate('location.href'),url);
  console.log('PASS creator and direct guests authenticated, two-way text, stable renders and single reconnect');
  async function recordNote() {
    await creator.evaluate('document.querySelector("[aria-label=\'Record voice note\']").click()');
    await delay(1700);
    await creator.evaluate('document.querySelector("[title=\'Send voice note\']").click()');
  }
  await recordNote();
  await remaining.wait('!!document.querySelector("[aria-label=\'Play voice note\']")','epoch one voice delivery');
  await creator.evaluate('document.querySelector("[title=\'View participants\']").click()');
  // Model a creator whose first rotation request carries a stale epoch.
  await creator.evaluate(`const sendFrame=lastSocket.send.bind(lastSocket);
    lastSocket.send=function(payload) {
      const frame=JSON.parse(payload);
      if(frame.type==='EJECT_AND_REKEY') {
        lastSocket.send=sendFrame;
        return sendFrame(JSON.stringify({...frame,expectedCurrentEpoch:0}));
      }
      return sendFrame(payload);
    }`);
  await creator.evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Remove" && b.parentElement.innerText.includes("First")).click()');
  await creator.wait('document.body.innerText.includes("Expected current epoch")','rejected rotation');
  assert.equal(await creator.evaluate('Object.values(sessionStorage).some(s=>s.includes(\'"keyEpoch":2\'))'), false);
  await message(creator, first, 'original key after rejected rotation');
  await creator.evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Remove" && b.parentElement.innerText.includes("First")).click()');
  await first.wait('location.pathname==="/"','removed guest left room');
  await remaining.wait('Object.values(sessionStorage).some(s=>s.includes(\'"keyEpoch":2\'))','remaining guest rekey');
  await creator.wait('Object.values(sessionStorage).some(s=>s.includes(\'"keyEpoch":2\'))','creator rekey acknowledgement');
  await creator.connected();
  await message(creator,remaining,'rotated fixture');
  console.log('PASS rotated message');
  const rejected = await guest('Rejected');
  await creator.click('Reject');
  await rejected.wait('document.body.innerText.includes("Admission declined")','guest rejection');
  assert.equal(await rejected.evaluate('socketCount'),0);
  const approved = await guest('Approved');
  await creator.click('Approve');
  console.log('Approval sent');
  await approved.connected();
  await message(approved,remaining,'approved fixture');
  await remaining.evaluate('location.reload()');
  await remaining.connected();
  await message(remaining,creator,'restored epoch');
  console.log('PASS restored epoch');
  await recordNote();
  const playButtons = 'document.querySelectorAll("[aria-label=\'Play voice note\']")';
  await remaining.wait(playButtons+'.length===2','both voice epochs after refresh');
  for (const index of [0,1]) {
    await remaining.evaluate(playButtons+'['+index+'].click()');
    await remaining.wait('!!document.querySelector("[aria-label=\'Pause voice note\']")','decrypted voice playback');
    await remaining.wait(playButtons+'.length===2','voice playback ended');
  }
  await creator.click('End Room');
  await remaining.wait('location.pathname==="/"','room closure');
  console.log('PASS ejection, post-rotation text, approval, refresh, voice playback and end-room notification');
  if (!process.argv.includes('--skip-expiry-wait')) {
    await expiring.wait('location.pathname==="/"','natural expiry notification', 310000);
    const expiredInfo = await fetch(expiryUrl.replace('/chat/', '/api/chat/rooms/'));
    assert.equal(expiredInfo.status,410);
    console.log('PASS natural five-minute expiry and access termination');
  }
  await call('Browser.close');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  cdp?.terminate();
  chrome?.kill();
  await Promise.race([mf.dispose(), delay(3000)]);
  const target = await realpath(temp);
  if (dirname(target) === await realpath(tmpdir()) && /^txtli-browser-[a-zA-Z0-9]+$/.test(basename(target))) {
    await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() => console.warn('Temporary browser profile cleanup pending'));
  }
  process.exit(process.exitCode || 0);
}
