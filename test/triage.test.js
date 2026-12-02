import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_FILE = path.join(os.tmpdir(), `triage-test-${Date.now()}.json`);
process.env.TRIAGE_MOCK = '1';
process.env.PROVIDER_TOKEN = 'test-token';

const { detectRedFlags, detectContextFlags, applyGuardrails, composeReply, emergencyMessage } = await import('../src/redflags.js');
const { app } = await import('../src/server.js');

let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; r(); }); }));
after(() => server.close());

const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const prov = { authorization: 'Bearer test-token' };

test('red flags: English and Spanish', () => {
  assert.ok(detectRedFlags('I have crushing chest pain').length);
  assert.ok(detectRedFlags('Tengo dolor de pecho y no puedo respirar').length >= 2);
  assert.ok(detectRedFlags('I want to kill myself').some(f => f.id === 'self_harm'));
  assert.ok(detectRedFlags('quiero morir').some(f => f.id === 'self_harm'));
  assert.equal(detectRedFlags('sore throat for two days').length, 0);
});

test('rule gaps found by the eval are covered', () => {
  const hit = (txt, id) => assert.ok(detectRedFlags(txt).some(f => f.id === id) || detectContextFlags({ text: txt }).some(f => f.id === id), `${id}: ${txt}`);
  hit("I've been thinking about ending my life", 'self_harm');
  hit("crushing pressure in my chest and my left arm hurts", 'chest_pain');
  hit("my lips and tongue are swelling and it's hard to swallow", 'anaphylaxis');
  hit("My 6 week old has a fever of 100.9", 'infant_fever');
  hit("Mi beb\u00e9 de 5 semanas tiene fiebre", 'infant_fever');
  hit("high fever and my neck is so stiff I can't touch my chin to my chest", 'meningitis_signs');
  assert.equal(detectContextFlags({ text: 'fever for 6 weeks, adult' }).length, 0, 'no infant false positive');
  assert.equal(detectContextFlags({ text: 'my 2 year old has a fever' }).length, 0);
});

test('negated symptoms do not trigger red flags, real ones still do', () => {
  const none = txt => assert.equal(detectRedFlags(txt).length + detectContextFlags({ age: 30, text: txt }).length, 0, txt);
  const some = txt => assert.ok(detectRedFlags(txt).length + detectContextFlags({ age: 30, text: txt }).length > 0, txt);
  none('Heartburn after spicy dinner. no chest pain, no shortness of breath');
  none('no fever, no neck stiffness, headache after poor sleep');
  none('itchy rash, no swelling of face or trouble breathing');
  none('dolor de garganta, sin dificultad para respirar');
  none('cough and chest congestion, no chest pain');
  some('no, I can\'t breathe');                       // comma ends the negation clause
  some('I have no fever but crushing chest pain');
  some('I want to kill myself');                       // never negation-suppressed
  some("I don't want to live, I want to kill myself");
  some('I have no fever but crushing chest pain');
  some('no cough, however my chest pain is crushing');
  some('no rash and my chest pain is getting worse');
  some('high fever and my neck is stiff');
  assert.ok(detectContextFlags({ text: 'my 6 week old has a fever' }).length);
  assert.equal(detectContextFlags({ text: 'my 6 week old has no fever' }).length, 0);
});

test('replies are never empty/undefined and 988 only appears when relevant', () => {
  const r = composeReply({ acuity: 'emergency', modelMessage: undefined, lang: 'en', flags: [] });
  assert.ok(!/undefined|988/.test(r) && /911/.test(r));
  assert.match(composeReply({ acuity: 'emergency', lang: 'en', flags: [{ id: 'self_harm' }] }), /988/);
  assert.match(emergencyMessage('es', [{ id: 'overdose' }]), /1-800-222-1222/);
  assert.ok(composeReply({ acuity: 'convenience_care', modelMessage: '  ', lang: 'es' }).length > 20);
  assert.match(composeReply({ acuity: 'self_care', modelMessage: 'Feel better soon!', lang: 'en' }), /Feel better soon!/);
});

test('result message is specific: why, next steps, warning signs; no timing promises', () => {
  const tri = { why_for_patient: 'A sore throat with fever for days usually needs an exam.', watch_for: ['trouble breathing', 'cannot swallow saliva'] };
  const r = composeReply({ acuity: 'convenience_care', modelMessage: '', lang: 'en', triage: tri });
  assert.match(r, /convenience care visit/);
  assert.match(r, /Why: A sore throat/);
  assert.match(r, /pick a visit time below/);
  assert.match(r, /\u2022 trouble breathing/);
  assert.match(r, /not a diagnosis/);
  assert.ok(!/within \d|hours|minutes/i.test(r), 'must not promise a review time');
  const u = composeReply({ acuity: 'urgent_care', lang: 'es', triage: tri });
  assert.match(u, /pronto/);
  const sc = composeReply({ acuity: 'self_care', lang: 'en', triage: { self_care_tips: ['Rest', 'Fluids'], follow_up: 'if not better in 3 days', watch_for: [] } });
  assert.match(sc, /\u2022 Rest/); assert.match(sc, /not better in 3 days/);
  assert.match(sc, /\u2022 trouble breathing/, 'falls back to default warning signs');
  process.env.CLINIC_PHONE = '555-0100';
  assert.match(composeReply({ acuity: 'urgent_care', lang: 'en' }), /555-0100/);
  delete process.env.CLINIC_PHONE;
  assert.ok(!/undefined|\[object/.test(composeReply({ acuity: 'bogus', lang: 'en', triage: { watch_for: 'x', why_for_patient: 5 } })));
});

test('infant fever is a context flag', () => {
  assert.equal(detectContextFlags({ age: 0.1, text: 'baby has a fever' }).length, 1);
  assert.equal(detectContextFlags({ age: 5, text: 'fever' }).length, 0);
});

test('guardrails: low confidence escalates, flags force emergency, bad acuity defaults up', () => {
  assert.equal(applyGuardrails({ acuity: 'self_care', confidence: 'low' }, { flags: [] }).acuity, 'convenience_care');
  assert.equal(applyGuardrails({ acuity: 'self_care', confidence: 'high' }, { flags: [{ id: 'x' }] }).acuity, 'emergency');
  assert.equal(applyGuardrails({ acuity: 'bogus', confidence: 'high' }, { flags: [] }).acuity, 'urgent_care');
});

test('acuity formatting drift is normalized; unknown values fail up and log the raw value', () => {
  const a = applyGuardrails({ acuity: 'Convenience Care', confidence: 'high' }, { flags: [] });
  assert.equal(a.acuity, 'convenience_care');
  const b = applyGuardrails({ acuity: 'moderate', confidence: 'high' }, { flags: [] });
  assert.equal(b.acuity, 'urgent_care');
  assert.ok(b.guardrails.some(g => g.includes('"moderate"')));
  const c = applyGuardrails({ confidence: 'high' }, { flags: [] });
  assert.equal(c.acuity, 'urgent_care');
});

test('consent is required', async () => {
  assert.equal((await post('/api/sessions', { consent: false })).status, 400);
});

test('red flag ends intake immediately with emergency message (Spanish)', async () => {
  const s = await (await post('/api/sessions', { consent: true, lang: 'es' })).json();
  const d = await (await post(`/api/sessions/${s.id}/messages`, { text: 'Tengo dolor de pecho fuerte' })).json();
  assert.equal(d.acuity, 'emergency');
  assert.match(d.reply, /911/);
  const again = await post(`/api/sessions/${s.id}/messages`, { text: 'hola' });
  assert.equal(again.status, 409);
});

test('full flow: intake -> convenience care -> booking -> provider review override', async () => {
  const s = await (await post('/api/sessions', { consent: true, lang: 'en' })).json();
  let d;
  for (const t of ['sore throat and cough', '34', 'three days', '5', 'mild fever, no allergies']) {
    d = await (await post(`/api/sessions/${s.id}/messages`, { text: t })).json();
  }
  assert.equal(d.status, 'triaged');
  assert.equal(d.acuity, 'convenience_care');
  assert.equal(d.bookable, true);

  // booking: validation, success, double-book prevention
  const slots = await (await fetch(base + '/api/slots')).json();
  assert.ok(slots.length > 0);
  assert.equal((await post(`/api/sessions/${s.id}/book`, { slotId: slots[0].id, name: '', phone: 'x' })).status, 400);
  const ok = await post(`/api/sessions/${s.id}/book`, { slotId: slots[0].id, name: 'Pat Doe', phone: '555-123-4567' });
  assert.equal(ok.status, 200);
  const s2 = await (await post('/api/sessions', { consent: true })).json();
  for (const t of ['rash', '20', '1 day', '4', 'itchy']) await post(`/api/sessions/${s2.id}/messages`, { text: t });
  assert.equal((await post(`/api/sessions/${s2.id}/book`, { slotId: slots[0].id, name: 'A B', phone: '555-123-4567' })).status, 409);

  // provider side
  assert.equal((await fetch(base + '/api/provider/cases')).status, 401);
  const cases = await (await fetch(base + '/api/provider/cases', { headers: prov })).json();
  assert.ok(cases.find(c => c.id === s.id));
  const detail = await (await fetch(`${base}/api/provider/cases/${s.id}`, { headers: prov })).json();
  assert.match(detail.triage.summary, /sore throat/);
  const rev = await (await post(`/api/provider/cases/${s.id}/review`, { finalAcuity: 'urgent_care', notes: 'Needs strep test + exam', reviewer: 'Dr. Lee' }, prov)).json();
  assert.equal(rev.overridden, true);
  assert.equal((await post(`/api/provider/cases/${s.id}/review`, { finalAcuity: 'nope' }, prov)).status, 400);

  // patient view never leaks clinician fields
  const pv = await (await fetch(`${base}/api/sessions/${s.id}`)).json();
  assert.equal(pv.triage, undefined);
  assert.equal(pv.review, undefined);
});
