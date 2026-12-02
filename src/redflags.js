// Deterministic safety layer. Runs BEFORE and AFTER the LLM and always wins.
// These rules are illustrative and MUST be reviewed/expanded by clinical staff
// before any real-world use.

const RULES = [
  { id: 'chest_pain', label: 'Possible cardiac event',
    re: /(chest (pain|pressure|tightness)|(pressure|pain|tightness|squeezing|crushing) (in|on|across) (my |the )?chest|crushing (chest|pain)|pain (in|down) (my )?(left )?arm.*(chest|jaw)|heart attack)/i },
  { id: 'stroke', label: 'Possible stroke',
    re: /(face (is )?droop|slurred speech|can'?t speak|sudden(ly)? (weak|numb)|weakness on one side|sudden (vision loss|confusion)|worst headache of my life|thunderclap)/i },
  { id: 'breathing', label: 'Severe breathing difficulty',
    re: /(can'?t breathe|cannot breathe|struggling to breathe|gasping|turning blue|lips (are )?blue|severe shortness of breath|throat (is )?closing)/i },
  { id: 'anaphylaxis', label: 'Possible anaphylaxis',
    re: /(anaphyla|swelling (of )?(my )?(tongue|lips|throat|face).*(breath|swallow)|(tongue|lips|throat|face)\b.{0,40}(swell|swollen|swelling).{0,80}(breath|swallow)|(hard|trouble|difficult\w*|can'?t) (to )?(swallow|breathe).{0,80}(swell|swollen|swelling)|hives.*(breath|throat))/i },
  { id: 'bleeding', label: 'Severe bleeding',
    re: /(won'?t stop bleeding|bleeding (heavily|a lot|profusely)|soaking through|vomiting blood|coughing (up )?blood|blood in (my )?stool.*(dizzy|faint))/i },
  { id: 'consciousness', label: 'Loss of consciousness / seizure',
    re: /(passed out|unconscious|unresponsive|seizure|convulsing|fainted and)/i },
  { id: 'self_harm', label: 'Suicidal ideation / self-harm',
    re: /(kill(ing)? myself|suicid|end(ing)? (my (own )?life|it all)|want(ing)? to die|hurt myself|self[- ]harm|don'?t want to be alive)/i },
  { id: 'overdose', label: 'Overdose / poisoning',
    re: /(overdos|took too many (pills|tablets)|swallowed (bleach|poison)|poison(ed|ing))/i },
  { id: 'head_trauma', label: 'Serious head injury',
    re: /(head (injury|trauma).*(vomit|confus|drows|passed out)|hit (my )?head.*(vomit|confus|passed out))/i },
  { id: 'pregnancy', label: 'Pregnancy emergency',
    re: /(pregnan.*(heavy bleeding|severe (abdominal|belly) pain|no (baby )?movement)|ectopic)/i },
];

const RULES_ES = {
  chest_pain: /(dolor (de|en el) pecho|presi[oó]n en el pecho|opresi[oó]n en el pecho|infarto|ataque al coraz[oó]n)/i,
  stroke: /(cara ca[ií]da|habla (arrastrada|confusa)|no puedo hablar|debilidad (repentina|de un lado)|entumecimiento repentino|p[eé]rdida (repentina )?de (la )?visi[oó]n|peor dolor de cabeza de mi vida)/i,
  breathing: /(no puedo respirar|me cuesta (mucho )?respirar|falta de aire (severa|grave)|labios (azules|morados)|se me cierra la garganta)/i,
  anaphylaxis: /(anafilaxia|hinchaz[oó]n (de|en) (la )?(lengua|labios|garganta|cara).*(respirar|tragar))/i,
  bleeding: /(no para de sangrar|sangrado (abundante|fuerte)|vomit(o|ando) sangre|tos(o|iendo) sangre)/i,
  consciousness: /(me desmay[eé]|se desmay[oó]|inconsciente|no responde|convulsi[oó]n|convulsiones|ataque epil[eé]ptico)/i,
  self_harm: /(quiero morir|matarme|suicid|quitarme la vida|hacerme da[nñ]o|no quiero vivir)/i,
  overdose: /(sobredosis|tom[eé] demasiadas pastillas|envenen|trag[oó] (lej[ií]a|veneno))/i,
  head_trauma: /(golpe en la cabeza.*(v[oó]mit|confus|somnolien|desmay)|me golpe[eé] la cabeza.*(v[oó]mit|confus|desmay))/i,
  pregnancy: /(embarazada.*(sangrado (abundante|fuerte)|dolor (abdominal )?(severo|fuerte)|no (siento|se mueve))|embarazo ect[oó]pico)/i,
};

// --- Negation handling -------------------------------------------------------
// "no chest pain" / "sin fiebre" must not trigger a red flag. A match counts as
// negated only if a negation word appears earlier in the SAME clause (no
// punctuation or newline between them), so "no, I can't breathe" still fires.
// Self-harm and overdose rules are never negation-suppressed (fail toward safety).
const NEGATION = /\b(no|not|never|without|none|denies|denied|deny|nor|neither|haven'?t|hasn'?t|don'?t have|doesn'?t have|didn'?t have|negative for|sin|ni|nunca|ning[u\u00fa]n|ninguna?|niega|descarta)\b/i;
const CLAUSE_BREAK = /[.,;:!?\n]|\b(?:but|however|although|though|except|pero|aunque|excepto|salvo)\b|\band (?:i|my|he|she|they|now|also)\b|\by (?:tengo|me|mi|ahora)\b/i;
const NEVER_NEGATED = new Set(['self_harm', 'overdose']);

function hasUnnegatedMatch(re, text) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  for (const m of text.matchAll(g)) {
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    // Contrast words and new subjects end the negation: "no fever BUT chest pain", "no cough and my chest hurts".
    const clause = before.split(CLAUSE_BREAK).pop();
    if (!NEGATION.test(clause)) return true;
  }
  return false;
}

export function detectRedFlags(text) {
  const t = String(text || '');
  const test = (id, re) => (re ? (NEVER_NEGATED.has(id) ? re.test(t) : hasUnnegatedMatch(re, t)) : false);
  return RULES
    .filter(r => test(r.id, r.re) || test(r.id, RULES_ES[r.id]))
    .map(({ id, label }) => ({ id, label }));
}

// Infer a very young infant's age (in years) from phrases like "6 week old", "3-day-old", "bebé de 5 semanas".
function infantAgeFromText(t) {
  const en = t.match(/(\d+)[- ]?(day|week|wk)s?[- ]?old/i);
  if (en) return Number(en[1]) * (/day/i.test(en[2]) ? 1 / 365 : 7 / 365);
  const mo = t.match(/(\d+)[- ]?months?[- ]?old/i);
  if (mo) return Number(mo[1]) / 12;
  const es = t.match(/beb[e\u00e9] de (\d+) (semanas?|d[i\u00ed]as?|meses)/i);
  if (es) return Number(es[1]) * (/d/i.test(es[2][0]) && !/meses/i.test(es[2]) ? 1 / 365 : /semana/i.test(es[2]) ? 7 / 365 : 1 / 12);
  return undefined;
}

// Context-dependent rules that need structured data (age etc.)
export function detectContextFlags({ age, text }) {
  const flags = [];
  const t = String(text || '');
  const fever = hasUnnegatedMatch(/(fever|temperature of (10[0-9]|39|40)|feels? hot|fiebre|calentura|temperatura alta)/i, t);
  const effectiveAge = typeof age === 'number' ? age : infantAgeFromText(t);
  if (typeof effectiveAge === 'number' && effectiveAge < 0.25 && fever)
    flags.push({ id: 'infant_fever', label: 'Fever in infant under 3 months' });
  const stiffNeck = hasUnnegatedMatch(/(stiff neck|neck (is )?(so |very |really )?stiff(?!ness)|can'?t (touch|bend|put).{0,25}chin|cuello r[i\u00ed]gido|rigidez (en|de) (el )?cuello)/i, t);
  if (stiffNeck && fever)
    flags.push({ id: 'meningitis_signs', label: 'Fever with stiff neck (possible meningitis)' });
  return flags;
}

const MSG = {
  en: {
    emergency: 'Based on what you described, this could be a medical emergency. Please call 911 (or your local emergency number) now or go to the nearest emergency room. If you feel faint or very unwell, do not drive yourself.',
    selfHarm: 'If you are thinking about harming yourself, call or text 988 (Suicide & Crisis Lifeline) right now. You do not have to go through this alone.',
    poison: 'For poisoning or overdose you can also call Poison Control at 1-800-222-1222 while you get help.',
    urgent_care: 'Based on what you shared, you should be seen in person soon. A clinician will review this. If things get worse or you feel unsafe, call 911 or go to the ER.',
    convenience_care: 'Based on what you shared, a convenience care visit looks like a good fit. A clinician will review this. If things get worse or you feel unsafe, call 911 or go to the ER.',
    self_care: 'Based on what you shared, home care may be reasonable. A clinician will review this. If things get worse or you feel unsafe, call 911 or go to the ER.',
  },
  es: {
    emergency: 'Seg\u00fan lo que describe, esto podr\u00eda ser una emergencia m\u00e9dica. Llame al 911 ahora o vaya a la sala de emergencias m\u00e1s cercana. Si se siente mareado o muy mal, no conduzca usted mismo.',
    selfHarm: 'Si est\u00e1 pensando en hacerse da\u00f1o, llame o env\u00ede un mensaje de texto al 988 (L\u00ednea de Prevenci\u00f3n del Suicidio y Crisis; hay ayuda en espa\u00f1ol) ahora mismo. No tiene que pasar por esto solo.',
    poison: 'En caso de envenenamiento o sobredosis, tambi\u00e9n puede llamar a Control de Envenenamientos al 1-800-222-1222 mientras busca ayuda.',
    urgent_care: 'Seg\u00fan lo que comparti\u00f3, deber\u00eda ser evaluado en persona pronto. Un profesional de salud revisar\u00e1 esto. Si empeora o se siente en peligro, llame al 911 o vaya a emergencias.',
    convenience_care: 'Seg\u00fan lo que comparti\u00f3, una visita de atenci\u00f3n de conveniencia parece adecuada. Un profesional de salud revisar\u00e1 esto. Si empeora o se siente en peligro, llame al 911 o vaya a emergencias.',
    self_care: 'Seg\u00fan lo que comparti\u00f3, el cuidado en casa podr\u00eda ser razonable. Un profesional de salud revisar\u00e1 esto. Si empeora o se siente en peligro, llame al 911 o vaya a emergencias.',
  },
};

// Emergency text; the 988 / Poison Control lines appear only when relevant flags fired.
export function emergencyMessage(lang, flags = []) {
  const m = MSG[lang] || MSG.en;
  const ids = new Set(flags.map(f => f.id));
  return [m.emergency, ids.has('self_harm') && m.selfHarm, ids.has('overdose') && m.poison].filter(Boolean).join('\n\n');
}

// ---- Patient-facing result message (built AFTER guardrails so it always matches the final care level) ----
const RESULT = {
  en: {
    rec: {
      self_care: "Based on what you've told me, home care looks reasonable for now.",
      convenience_care: "Based on what you've told me, a convenience care visit looks like a good fit.",
      urgent_care: "Based on what you've told me, you should be seen in person soon, ideally today. This looks like more than a convenience care visit usually covers.",
    },
    next: {
      self_care: "What happens next: no visit is needed right now. If you would like to be seen anyway, contact the clinic.",
      convenience_care: "What happens next: pick a visit time below. A clinician reviews your answers before you are seen and may adjust this recommendation.",
      urgent_care: "What happens next: a clinician at the clinic will review your answers, but please do not wait on that. Get seen in person soon, at an urgent care center or by contacting the clinic.",
    },
    why: 'Why: ', tips: 'In the meantime:', follow: 'Check back in: ',
    watch: 'Call 911 or go to the ER right away if you notice:',
    watchDefault: ['trouble breathing', 'chest pain or pressure', 'confusion or fainting', 'severe pain that is getting worse', 'symptoms that quickly get worse'],
    call: p => `Questions, or cannot be seen soon? Call the clinic at ${p}.`,
    foot: 'This is not a diagnosis. A clinician at the clinic reviews every result.',
  },
  es: {
    rec: {
      self_care: 'Seg\u00fan lo que me cont\u00f3, el cuidado en casa parece razonable por ahora.',
      convenience_care: 'Seg\u00fan lo que me cont\u00f3, una visita de atenci\u00f3n de conveniencia parece adecuada.',
      urgent_care: 'Seg\u00fan lo que me cont\u00f3, deber\u00eda ser evaluado en persona pronto, idealmente hoy. Parece ser m\u00e1s de lo que una visita de atenci\u00f3n de conveniencia suele cubrir.',
    },
    next: {
      self_care: 'Qu\u00e9 sigue: no necesita una visita por ahora. Si de todos modos desea ser atendido, comun\u00edquese con la cl\u00ednica.',
      convenience_care: 'Qu\u00e9 sigue: elija una hora para su visita m\u00e1s abajo. Un profesional de salud revisa sus respuestas antes de atenderle y puede ajustar esta recomendaci\u00f3n.',
      urgent_care: 'Qu\u00e9 sigue: un profesional de la cl\u00ednica revisar\u00e1 sus respuestas, pero por favor no espere por eso. Acuda pronto en persona a un centro de atenci\u00f3n urgente o comun\u00edquese con la cl\u00ednica.',
    },
    why: 'Por qu\u00e9: ', tips: 'Mientras tanto:', follow: 'Vuelva a consultar: ',
    watch: 'Llame al 911 o vaya a emergencias de inmediato si nota:',
    watchDefault: ['dificultad para respirar', 'dolor u opresi\u00f3n en el pecho', 'confusi\u00f3n o desmayo', 'dolor fuerte que empeora', 's\u00edntomas que empeoran r\u00e1pidamente'],
    call: p => `\u00bfPreguntas, o no puede ser atendido pronto? Llame a la cl\u00ednica al ${p}.`,
    foot: 'Esto no es un diagn\u00f3stico. Un profesional de la cl\u00ednica revisa cada resultado.',
  },
};

// Model output is untrusted: keep only short plain strings / short string lists.
const cleanStr = (v, max = 300) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const cleanList = (v, n = 4, max = 140) => (Array.isArray(v) ? v.map(x => cleanStr(x, max)).filter(Boolean).slice(0, n) : []);
const bullets = xs => xs.map(x => `\u2022 ${x}`).join('\n');

// Final patient-facing text. Never empty/undefined. For emergencies the safety text always leads.
// `triage` (optional) carries the model's structured fields; the wording around them is fixed here.
export function composeReply({ acuity, modelMessage, lang, flags = [], triage = null }) {
  const m = MSG[lang] || MSG.en;
  const r = RESULT[lang] || RESULT.en;
  const own = cleanStr(modelMessage, 600);
  if (acuity === 'emergency') return [emergencyMessage(lang, flags), own].filter(Boolean).join('\n\n');
  const level = r.rec[acuity] ? acuity : 'urgent_care';
  const t = triage || {};
  const why = cleanStr(t.why_for_patient);
  const tips = acuity === 'self_care' ? cleanList(t.self_care_tips) : [];
  const follow = cleanStr(t.follow_up);
  const watch = cleanList(t.watch_for);
  const phone = cleanStr(process.env.CLINIC_PHONE, 40);
  return [
    r.rec[level] + (why ? `\n${r.why}${why}` : ''),
    r.next[level],
    tips.length ? `${r.tips}\n${bullets(tips)}` : '',
    follow ? `${r.follow}${follow}` : '',
    `${r.watch}\n${bullets(watch.length ? watch : r.watchDefault)}`,
    phone ? r.call(phone) : '',
    own,
    r.foot,
  ].filter(Boolean).join('\n\n');
}

export const ACUITY_ORDER = ['self_care', 'convenience_care', 'urgent_care', 'emergency'];

export function bumpAcuity(level) {
  const i = ACUITY_ORDER.indexOf(level);
  return ACUITY_ORDER[Math.min(ACUITY_ORDER.length - 1, Math.max(0, i) + 1)];
}

// Final server-side guardrails applied to any triage result (LLM or mock).
// Final server-side guardrails applied to any triage result (LLM or mock).
export function applyGuardrails(triage, { flags }) {
  const out = { ...triage, guardrails: [] };
  // Tolerate harmless formatting drift ("Convenience Care", "urgent-care") but never guess beyond that.
  const raw = out.acuity;
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : raw;
  if (ACUITY_ORDER.includes(norm)) {
    out.acuity = norm;
    if (norm !== raw) out.guardrails.push(`acuity_normalized(raw: ${JSON.stringify(raw)})`);
  } else {
    out.acuity = 'urgent_care';
    out.guardrails.push(`invalid_acuity_defaulted_to_urgent_care(raw: ${JSON.stringify(raw)})`);
  }
  if (flags.length) {
    out.acuity = 'emergency';
    out.guardrails.push('red_flag_forced_emergency');
  } else if (out.confidence === 'low' && out.acuity !== 'emergency') {
    out.acuity = bumpAcuity(out.acuity);
    out.guardrails.push('low_confidence_escalated_one_level');
  }
  return out;
}
