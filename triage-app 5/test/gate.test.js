import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_FILE = path.join(os.tmpdir(), `triage-gate-${Date.now()}.json`);
process.env.TRIAGE_MOCK = '1';
process.env.PROVIDER_TOKEN = 'a-long-test-token';
process.env.DEMO_PASSWORD = 'letmein';
process.env.MAX_SESSIONS_PER_IP_HOUR = '3';

const { app } = await import('../src/server.js');
let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; r(); }); }));
after(() => server.close());
const basic = pw => ({ authorization: 'Basic ' + Buffer.from('anyone:' + pw).toString('base64') });

test('healthz is open; pages and patient API need the password', async () => {
  assert.equal((await fetch(base + '/healthz')).status, 200);
  const r = await fetch(base + '/');
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /Basic/);
  assert.equal((await fetch(base + '/api/slots')).status, 401);
  assert.equal((await fetch(base + '/', { headers: basic('wrong') })).status, 401);
  assert.equal((await fetch(base + '/', { headers: basic('letmein') })).status, 200);
  assert.equal((await fetch(base + '/api/slots', { headers: basic('letmein') })).status, 200);
});

test('provider API uses its own token, not the demo password', async () => {
  assert.equal((await fetch(base + '/api/provider/cases', { headers: basic('letmein') })).status, 401);
  assert.equal((await fetch(base + '/api/provider/cases', { headers: { authorization: 'Bearer a-long-test-token' } })).status, 200);
});

test('session creation is rate limited per IP', async () => {
  const mk = () => fetch(base + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...basic('letmein') }, body: JSON.stringify({ consent: true }) });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await mk()).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});
