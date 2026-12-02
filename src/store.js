// Minimal JSON-file store for the prototype. Replace with Postgres (encrypted at
// rest, HIPAA-eligible hosting) for production.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE = process.env.DB_FILE || path.join(process.cwd(), 'data', 'db.json');
let db = { sessions: {}, audit: [] };

if (fs.existsSync(FILE)) {
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* start fresh */ }
}

function persist() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(db, null, 2));
}

export const newId = () => crypto.randomUUID();

export function createSession() {
  const s = {
    id: newId(), createdAt: new Date().toISOString(), status: 'intake',
    messages: [], triage: null, flags: [], review: null,
  };
  db.sessions[s.id] = s; persist(); return s;
}
export const getSession = id => db.sessions[id];
export function saveSession(s) { db.sessions[s.id] = s; persist(); }
export const listSessions = () => Object.values(db.sessions);

export function audit(actor, action, sessionId, detail = {}) {
  db.audit.push({ at: new Date().toISOString(), actor, action, sessionId, detail });
  persist();
}
export const getAudit = sessionId => db.audit.filter(a => a.sessionId === sessionId);
