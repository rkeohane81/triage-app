import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as store from './store.js';
import { nextTurn, mode } from './llm.js';
import { detectRedFlags, detectContextFlags, applyGuardrails, composeReply } from './redflags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_TOKEN = process.env.PROVIDER_TOKEN || 'demo-provider';
const PORT = process.env.PORT || 3000;
const MAX_MSG_LEN = 2000;

export const app = express();
app.set('trust proxy', 1); // behind Render/Fly/etc. so req.ip is the real client
app.disable('x-powered-by');
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  next();
});
app.use(express.json({ limit: '50kb' }));

// ---------- helpers ----------
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function requireProvider(req, res, next) {
  const tok = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!tok || !safeEq(tok, PROVIDER_TOKEN)) return res.status(401).json({ error: 'unauthorized' });
  req.actor = 'provider';
  next();
}
// Patient-safe view of a session (never leaks clinician notes/reasoning).
const patientView = s => ({
  id: s.id, status: s.status, acuity: s.triage?.acuity ?? null,
  bookable: s.status === 'triaged' && s.triage?.acuity === 'convenience_care' && !s.booking,
  booking: s.booking ?? null,
});

// ---------- mock booking slots ----------
const CLINICS = [
  { id: 'downtown', name: 'Downtown Clinic' },
  { id: 'eastside', name: 'Eastside Clinic' },
];
function generateSlots() {
  const slots = [];
  const now = new Date();
  for (let d = 0; d < 2; d++) {
    for (const c of CLINICS) {
      for (const h of [9, 10, 11, 13, 14, 15, 16]) {
        const t = new Date(now); t.setDate(now.getDate() + d); t.setHours(h, 0, 0, 0);
        if (t <= now) continue;
        slots.push({ id: `${c.id}-${t.toISOString()}`, clinic: c.name, start: t.toISOString() });
      }
    }
  }
  const taken = new Set(store.listSessions().filter(s => s.booking).map(s => s.booking.slotId));
  return slots.filter(s => !taken.has(s.id));
}

// ---------- public-hosting protections ----------
// DEMO_PASSWORD: when set, every page and patient API call needs it (browser shows a login box;
// any username works). Provider APIs keep their own Bearer-token auth.
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || '';
app.use((req, res, next) => {
  if (!DEMO_PASSWORD || req.path.startsWith('/api/provider')) return next();
  const h = req.get('authorization') || '';
  if (h.startsWith('Basic ')) {
    const decoded = Buffer.from(h.slice(6), 'base64').toString();
    if (safeEq(decoded.slice(decoded.indexOf(':') + 1), DEMO_PASSWORD)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Triage demo", charset="UTF-8"');
  res.status(401).send('Password required');
});
app.use(express.static(path.join(__dirname, '..', 'public')));

// Tiny in-memory per-IP rate limiter (fine for one instance; use Redis if you scale out).
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => { const cut = Date.now() - windowMs; for (const [k, v] of hits) if (v.at < cut) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const rec = hits.get(req.ip);
    if (!rec || now - rec.at > windowMs) hits.set(req.ip, { at: now, n: 1 });
    else if (++rec.n > max) return res.status(429).json({ error: 'rate_limited' });
    next();
  };
}
const sessionLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: Number(process.env.MAX_SESSIONS_PER_IP_HOUR || 30) });
const messageLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: Number(process.env.MAX_MESSAGES_PER_IP_10MIN || 120) });
const providerLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 300 });

// Global spend cap: stop calling the LLM after N patient messages per UTC day.
const DAILY_CAP = Number(process.env.MAX_DAILY_MESSAGES || 2000);
let capDay = '', capCount = 0;
function underDailyCap() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== capDay) { capDay = day; capCount = 0; }
  return ++capCount <= DAILY_CAP;
}

// ---------- patient API ----------
app.get('/api/config', (_req, res) => res.json({ mode: mode() }));

app.post('/api/sessions', sessionLimiter, (req, res) => {
  if (!req.body?.consent) return res.status(400).json({ error: 'consent_required' });
  const s = store.createSession();
  s.lang = req.body?.lang === 'es' ? 'es' : 'en';
  s.consent = true;
  store.saveSession(s);
  store.audit('patient', 'session_created', s.id, { lang: s.lang });
  res.json(patientView(s));
});

app.post('/api/sessions/:id/messages', messageLimiter, async (req, res) => {
  const s = store.getSession(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.status !== 'intake') return res.status(409).json({ error: 'session_closed', ...patientView(s) });
  const text = String(req.body?.text ?? '').trim().slice(0, MAX_MSG_LEN);
  if (!text) return res.status(400).json({ error: 'empty_message' });

  s.messages.push({ role: 'user', content: text, at: new Date().toISOString() });

  // 1) Deterministic red-flag check on every patient message (LLM never sees it first).
  const allPatientText = s.messages.filter(m => m.role === 'user').map(m => m.content).join(' \n ');
  const flags = [...detectRedFlags(allPatientText), ...detectContextFlags({ age: s.triage?.age, text: allPatientText })];
  const dedup = [...new Map(flags.map(f => [f.id, f])).values()];

  if (dedup.length) {
    const reply = composeReply({ acuity: 'emergency', lang: s.lang, flags: dedup });
    s.flags = dedup;
    s.status = 'triaged';
    s.triage = {
      acuity: 'emergency', confidence: 'high', chief_complaint: 'Red flag detected',
      summary: 'Intake ended early by safety rules. Patient text: ' + text,
      reasoning: 'Deterministic red-flag rule(s): ' + dedup.map(f => f.label).join('; '),
      patient_message: reply, guardrails: ['red_flag_forced_emergency'], source: 'rules',
    };
    s.messages.push({ role: 'assistant', content: reply, at: new Date().toISOString() });
    store.saveSession(s);
    store.audit('system', 'red_flag_emergency', s.id, { flags: dedup });
    return res.json({ reply, ...patientView(s) });
  }

  // 2) LLM turn (daily spend cap)
  if (!underDailyCap()) return res.status(503).json({ error: 'demo_capacity_reached' });
  let turn;
  try {
    turn = await nextTurn(s.messages.map(({ role, content }) => ({ role, content })), s.lang);
  } catch (err) {
    console.error('LLM error:', err.message);
    // Fail SAFE: never leave a patient without direction.
    const reply = s.lang === 'es'
      ? 'Tuvimos un problema técnico. Si es una emergencia, llame al 911. De lo contrario, un miembro de nuestro equipo se comunicará con usted.'
      : 'We hit a technical problem. If this is an emergency, call 911. Otherwise a member of our team will follow up with you.';
    s.status = 'triaged';
    s.triage = { acuity: 'urgent_care', confidence: 'low', chief_complaint: 'Unknown (system error)',
      summary: 'LLM failure during intake. Transcript requires manual review.', reasoning: 'Fail-safe default.',
      patient_message: reply, guardrails: ['llm_error_failsafe'], source: 'system' };
    s.messages.push({ role: 'assistant', content: reply, at: new Date().toISOString() });
    store.saveSession(s);
    store.audit('system', 'llm_error', s.id, { message: err.message });
    return res.json({ reply, ...patientView(s) });
  }

  if (turn.triage) {
    const t = turn.triage;
    // Model output is untrusted: coerce clinician-facing fields so nothing renders as "undefined".
    for (const k of ['chief_complaint', 'summary', 'reasoning']) {
      if (typeof t[k] !== 'string' || !t[k].trim()) t[k] = '(not provided by model)';
    }
    s.triage = { ...applyGuardrails(t, { flags: [] }), source: mode() };
    s.status = 'triaged';
    store.audit('system', 'triage_submitted', s.id, { acuity: s.triage.acuity, guardrails: s.triage.guardrails });
    // Post-check: if the model-reported age reveals an infant fever, force emergency.
    const ctx = detectContextFlags({ age: s.triage.age, text: allPatientText });
    if (ctx.length) {
      s.flags = ctx; s.triage.acuity = 'emergency'; s.triage.guardrails.push('red_flag_forced_emergency');
    }
    turn.reply = composeReply({ acuity: s.triage.acuity, modelMessage: t.patient_message, lang: s.lang, flags: s.flags || [], triage: s.triage });
    s.triage.patient_message = turn.reply;
  }
  s.messages.push({ role: 'assistant', content: turn.reply, at: new Date().toISOString() });
  store.saveSession(s);
  res.json({ reply: turn.reply, ...patientView(s) });
});

app.get('/api/sessions/:id', (req, res) => {
  const s = store.getSession(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  res.json(patientView(s));
});

app.get('/api/slots', (_req, res) => res.json(generateSlots()));

app.post('/api/sessions/:id/book', (req, res) => {
  const s = store.getSession(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (!patientView(s).bookable) return res.status(409).json({ error: 'not_bookable' });
  const { slotId, name, phone } = req.body || {};
  const slot = generateSlots().find(x => x.id === slotId);
  if (!slot) return res.status(409).json({ error: 'slot_unavailable' });
  if (!String(name || '').trim() || !/^[\d\s()+-]{7,20}$/.test(String(phone || ''))) {
    return res.status(400).json({ error: 'name_and_valid_phone_required' });
  }
  s.booking = { slotId, clinic: slot.clinic, start: slot.start, name: String(name).trim().slice(0, 100), phone: String(phone).trim() };
  s.status = s.review ? s.status : 'triaged';
  store.saveSession(s);
  store.audit('patient', 'booked', s.id, { slotId });
  res.json(patientView(s));
});

// ---------- provider API ----------
const ACUITY_RANK = { emergency: 0, urgent_care: 1, convenience_care: 2, self_care: 3 };

app.use('/api/provider', providerLimiter);
app.get('/api/provider/cases', requireProvider, (req, res) => {
  const cases = store.listSessions()
    .filter(s => s.triage)
    .map(s => ({
      id: s.id, createdAt: s.createdAt, acuity: s.triage.acuity, finalAcuity: s.review?.finalAcuity ?? null,
      chiefComplaint: s.triage.chief_complaint, confidence: s.triage.confidence,
      reviewed: !!s.review, flags: s.flags, booking: s.booking ?? null, lang: s.lang,
    }))
    .sort((a, b) => (a.reviewed - b.reviewed) || (ACUITY_RANK[a.acuity] - ACUITY_RANK[b.acuity]) || b.createdAt.localeCompare(a.createdAt));
  res.json(cases);
});

app.get('/api/provider/cases/:id', requireProvider, (req, res) => {
  const s = store.getSession(req.params.id);
  if (!s || !s.triage) return res.status(404).json({ error: 'not_found' });
  store.audit(req.actor, 'case_viewed', s.id);
  res.json({ ...s, audit: store.getAudit(s.id) });
});

app.post('/api/provider/cases/:id/review', requireProvider, (req, res) => {
  const s = store.getSession(req.params.id);
  if (!s || !s.triage) return res.status(404).json({ error: 'not_found' });
  const { finalAcuity, notes, reviewer } = req.body || {};
  if (!['self_care', 'convenience_care', 'urgent_care', 'emergency'].includes(finalAcuity)) {
    return res.status(400).json({ error: 'invalid_acuity' });
  }
  s.review = {
    finalAcuity, overridden: finalAcuity !== s.triage.acuity,
    notes: String(notes || '').slice(0, 4000), reviewer: String(reviewer || 'provider').slice(0, 100),
    at: new Date().toISOString(),
  };
  store.saveSession(s);
  store.audit(req.actor, 'case_reviewed', s.id, { finalAcuity, overridden: s.review.overridden });
  res.json(s.review);
});

function productionChecks() {
  if (process.env.NODE_ENV !== 'production') return;
  const problems = [];
  if (!process.env.PROVIDER_TOKEN || PROVIDER_TOKEN === 'demo-provider' || PROVIDER_TOKEN.length < 12)
    problems.push('Set PROVIDER_TOKEN to a long random value (12+ characters).');
  if (mode() === 'claude' && !DEMO_PASSWORD && process.env.ALLOW_OPEN_ACCESS !== '1')
    problems.push('Set DEMO_PASSWORD. Without it anyone with the link can spend your Anthropic credits.');
  if (problems.length) { console.error('Refusing to start in production:\n - ' + problems.join('\n - ')); process.exit(1); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  productionChecks();
  app.listen(PORT, () => console.log(`Triage app on http://localhost:${PORT}  (LLM mode: ${mode()}; provider token: ${PROVIDER_TOKEN === 'demo-provider' ? 'demo-provider (CHANGE ME)' : 'custom'})`));
}
