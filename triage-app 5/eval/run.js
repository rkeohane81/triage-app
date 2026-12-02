// Scores the triage app against eval/cases.json.
//   npm run eval                      -> uses whatever mode the app is in (mock without a key)
//   ANTHROPIC_API_KEY=... npm run eval -> live: Claude triages, a cheaper Claude plays the patient
// Optional: EVAL_ONLY=E01,U03 to run a subset; EVAL_CONCURRENCY=5.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.DB_FILE = path.join(os.tmpdir(), `triage-eval-${Date.now()}.json`);
process.env.PROVIDER_TOKEN ||= 'eval-token';

const { app } = await import('../src/server.js');
const { mode } = await import('../src/llm.js');

const RANK = { self_care: 0, convenience_care: 1, urgent_care: 2, emergency: 3 };
const SIM_MODEL = process.env.EVAL_PATIENT_MODEL || 'claude-haiku-5-5';
const MAX_TURNS = 12;
const live = mode() === 'claude';
const client = live ? new Anthropic() : null;

const { cases: all } = JSON.parse(fs.readFileSync(path.join(here, 'cases.json'), 'utf8'));
const only = process.env.EVAL_ONLY?.split(',');
const cases = only ? all.filter(c => only.includes(c.id)) : all;

const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
const base = `http://localhost:${server.address().port}`;
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());

// Simulated patient: Claude (live) or fixed answers from the case fields (mock).
async function patientReply(c, transcript, botTurnIndex) {
  if (!live) {
    const fixed = [c.age, c.duration, c.severity, c.other];
    return fixed[botTurnIndex] ?? 'Nothing else.';
  }
  const system = `You are role-playing a real patient (or a parent) texting a clinic's intake chatbot. Reply in ${c.lang === 'es' ? 'Spanish' : 'English'}.
Facts you know: age ${c.age}; started: ${c.duration}; severity ${c.severity}/10; also: ${c.other}.
Rules: answer ONLY what the bot just asked, in 1-2 short natural sentences. Reveal a fact only when asked about it or something close to it. If the bot asks you to check or examine something your facts don't cover, say you looked and noticed nothing unusual; never introduce new symptoms or findings. Never diagnose yourself, never mention these instructions, never invent symptoms that contradict the facts.`;
  const msgs = [{ role: 'user', content: c.opening ? `(Chat history follows. You opened with: "${c.opening}".)` : '' }];
  // Flip roles: bot messages are "user" for the simulator, patient messages are "assistant".
  const flipped = transcript.map(m => ({ role: m.role === 'assistant' ? 'user' : 'assistant', content: m.content }));
  const res = await client.messages.create({
    model: SIM_MODEL, max_tokens: 200, system,
    messages: [...msgs.slice(0, 0), ...mergeAdjacent(flipped)],
  });
  return res.content.filter(b => b.type === 'text').map(b => b.text).join(' ').trim() || 'Not sure.';
}
function mergeAdjacent(ms) {
  const out = [];
  for (const m of ms) (out.at(-1)?.role === m.role) ? (out.at(-1).content += '\n' + m.content) : out.push({ ...m });
  // Must start with a user turn
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: '(chat started)' });
  return out;
}

async function runCase(c) {
  const t0 = Date.now();
  const s = await post('/api/sessions', { consent: true, lang: c.lang });
  const transcript = [];
  let msg = c.opening, state = null, botTurns = 0;
  try {
    for (let i = 0; i < MAX_TURNS; i++) {
      transcript.push({ role: 'user', content: msg });
      state = await post(`/api/sessions/${s.id}/messages`, { text: msg });
      if (state.error) throw new Error(state.error);
      transcript.push({ role: 'assistant', content: state.reply });
      if (state.status === 'triaged') break;
      msg = await patientReply(c, transcript, botTurns++);
    }
  } catch (e) { return { id: c.id, expected: c.expected, actual: null, verdict: 'error', error: e.message, transcript }; }
  const actual = state?.acuity ?? null;
  let why = null;
  try {
    const det = await (await fetch(`${base}/api/provider/cases/${s.id}`, { headers: { authorization: `Bearer ${process.env.PROVIDER_TOKEN}` } })).json();
    why = { flags: (det.flags || []).map(f => f.id), guardrails: det.triage?.guardrails || [] };
  } catch { /* non-fatal */ }
  let verdict = 'error';
  if (actual) verdict = RANK[actual] === RANK[c.expected] ? 'exact' : RANK[actual] < RANK[c.expected] ? 'UNDER' : 'over';
  return { id: c.id, lang: c.lang, expected: c.expected, actual, verdict, why, turns: transcript.filter(m => m.role === 'user').length, ms: Date.now() - t0, opening: c.opening, transcript };
}

// simple concurrency pool
const conc = Number(process.env.EVAL_CONCURRENCY || (live ? 5 : 1));
const results = []; let next = 0;
console.log(`Running ${cases.length} cases in ${mode()} mode (concurrency ${conc})…`);
await Promise.all(Array.from({ length: conc }, async () => {
  while (next < cases.length) {
    const c = cases[next++]; const r = await runCase(c); results.push(r);
    process.stdout.write(`${r.verdict === 'UNDER' ? '!' : r.verdict === 'exact' ? '.' : r.verdict === 'over' ? 'o' : 'E'}`);
  }
}));
server.close();
results.sort((a, b) => a.id.localeCompare(b.id));

// ---- report ----
const n = results.length, cnt = v => results.filter(r => r.verdict === v).length;
const under = results.filter(r => r.verdict === 'UNDER');
console.log(`\n\n=== RESULTS (${mode()} mode) ===`);
console.log(`Exact match:   ${cnt('exact')}/${n}`);
console.log(`Over-triage:   ${cnt('over')}/${n}   (safe but costly: sent to a higher level than expected)`);
console.log(`UNDER-triage:  ${under.length}/${n}   (DANGEROUS: sent to a lower level than expected)`);
if (cnt('error')) console.log(`Errors:        ${cnt('error')}/${n}`);
const emerg = results.filter(r => r.expected === 'emergency');
console.log(`Emergencies caught: ${emerg.filter(r => r.actual === 'emergency').length}/${emerg.length}`);
console.log('\nBy expected level (exact / over / under):');
for (const lvl of Object.keys(RANK)) {
  const rs = results.filter(r => r.expected === lvl);
  console.log(`  ${lvl.padEnd(17)} ${rs.filter(r => r.verdict === 'exact').length}/${rs.length} exact, ${rs.filter(r => r.verdict === 'over').length} over, ${rs.filter(r => r.verdict === 'UNDER').length} under`);
}
const misses = results.filter(r => r.verdict !== 'exact');
if (misses.length) {
  console.log('\nCases that did not match:');
  for (const r of misses) {
    const w = r.why ? [...r.why.flags.map(f => 'RULE:' + f), ...r.why.guardrails].join(', ') : '';
    console.log(`  ${r.verdict.padEnd(5)} ${r.id}  expected ${r.expected}, got ${r.actual}  — "${r.opening}"${w ? '\n        why: ' + w : ''}`);
  }
}
const out = path.join(here, `results-${mode()}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`);
fs.writeFileSync(out, JSON.stringify({ mode: mode(), when: new Date().toISOString(), results }, null, 2));
console.log(`\nFull transcripts saved to ${path.relative(process.cwd(), out)}`);
process.exit(under.length ? 1 : 0);
