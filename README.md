# Convenience Care AI Triage (prototype)

Patient chat (`/`) + provider dashboard (`/provider.html`). English/Spanish, adults and children, mock booking slots.

## Run
    npm install
    npm start                      # mock engine, provider token "demo-provider"
    ANTHROPIC_API_KEY=sk-... PROVIDER_TOKEN=change-me npm start   # live Claude triage
    npm test

## Safety design
1. `src/redflags.js` regex rules (EN/ES) run on every patient message BEFORE the LLM; a hit ends intake with 911/988 guidance.
2. Server guardrails on every LLM result: low confidence escalates one level, invalid acuity defaults to urgent care, infant fever forces emergency.
3. LLM errors fail safe to urgent care + human review.
4. Every case is clinician-reviewed; overrides and an audit trail are recorded.
5. Patient API never returns clinician summary/reasoning.

## NOT production-ready
Rules and prompt need clinical review/validation (e.g. against Schmitt-Thompson protocols and labeled cases); JSON-file store -> encrypted Postgres; shared-token auth -> SSO/MFA; need HIPAA BAAs, retention policy, rate limiting, real scheduling, and FDA/legal review of CDS status.

## Hosting a shareable demo (Render)
1. Put this folder in a GitHub repo (do not commit `node_modules`, `data`, or any key; `.gitignore` covers them).
2. Render: New + > Blueprint > pick the repo. It reads `render.yaml` and asks for three secrets:
   `ANTHROPIC_API_KEY`, `PROVIDER_TOKEN` (long random), `DEMO_PASSWORD` (what testers type).
3. Share the `https://…onrender.com` URL and the password. Providers open `/provider.html` and use the provider token.

Protections: the app refuses to start in production with the default provider token, or with a live API key and no
`DEMO_PASSWORD`; per-IP rate limits; a daily message cap (`MAX_DAILY_MESSAGES`). Also set a monthly spend limit in the
Anthropic Console. The free Render plan sleeps when idle (first load takes ~30s) and its disk resets on restart, so
cases are not durable. FAKE DATA ONLY: real patient data needs a HIPAA-eligible host, a signed BAA with Anthropic, and the
other items under "NOT production-ready".
