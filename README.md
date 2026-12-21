# FinTrack

**Open-source finance and project operations for small agencies and service businesses.**

FinTrack brings invoicing, collections, project revenue, delivery status and shareable reports into one app, with an AI layer that works with any OpenAI-compatible model provider. It is built for how Indian service businesses actually get paid: invoices carry GST, clients deduct TDS, and the money that lands is not the number on the invoice.

It runs entirely on free tiers (Cloudflare Workers, Hugging Face Spaces, a hosted Postgres and Valkey), so a small team can self-host it at no cost.

**Live instance:** [twfintracker.worksmayukh.space](https://twfintracker.worksmayukh.space) (used in production by The Works, a digital agency in India)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## What it does

### Money
- **Invoices** with GST and TDS built in: billed, received, TDS deducted and still to collect are tracked separately, so "₹1,88,800 raised, ₹1,72,800 received" reconciles instead of looking short.
- **Upload an invoice once:** the AI reads the PDF or photo, fills the form (client, project, amounts, dates, milestone) and attaches the file. Values are matched to your own lists, never guessed.
- **Collections:** aging buckets, follow-up dates, reminders, retainers, a tax ledger, and CSV export.
- **Dashboards:** cash flow, collection rate, client concentration and at-risk projects.

### Projects and delivery
- **Projects** with billing and profit and loss, and a live **status board** (cards, list and kanban).
- **Shared links** for managers and clients: a read-only or limited-edit view of chosen records, with expiry, passwords and access logs.

### Pages
A built-in workspace for documents, sheets and databases:
- **Rich pages** with embeds, a PDF viewer with selectable text, and a slide player for PowerPoint and PDF decks.
- **Databases** with table, board, gallery and calendar views; filters, sorts, formulas and per-person columns.
- **Import** a CSV or a whole Excel workbook (one database per tab), or **keep a database in sync with a Google Sheet** in one click.
- **Publish** any page or database. Visitors can:
  - search, filter, sort, freeze and resize columns
  - see Insights and a pivot table
  - read rows in full
  - leave notes on selected cells

  As the owner, you see where each note came from.

### AI
- **One gateway for every AI feature:** add any OpenAI-compatible provider, set a priority order (P1, P2, P3…) with automatic fallback, daily and monthly limits, and a circuit breaker. See which provider answered each call.
- **Assistant, reports and summaries** over your own data: a board-pack report, a delivery briefing, invoice reading and page building.
- Provider keys are stored encrypted, and prompts and answers are never logged.

### Security and operations
- Email, Google and Zoho sign-in; roles and per-user permissions; per-account login limits; API keys; an emergency "sign everyone out".
- A full audit trail with field-level change history.
- Nightly database backups, kept for 30 days ([docs/BACKUPS.md](docs/BACKUPS.md)).
- An incident runbook ([docs/INCIDENT_RESPONSE.md](docs/INCIDENT_RESPONSE.md)).
- Alerts to Slack, Discord or email when something breaks.
- An installable phone app (PWA) with a native-style tab bar.

---

## Stack

| Layer | Technology | Where it runs |
|---|---|---|
| Frontend | React 18, Vite, Tailwind | Cloudflare Workers (static assets) |
| Backend | FastAPI, Python 3.11 | Hugging Face Spaces (Docker) |
| Records | [Teable](https://teable.io) (spreadsheet-database), mirrored to Postgres | teable.io |
| Database | PostgreSQL (asyncpg, Alembic migrations) | any hosted Postgres |
| Cache and rate limits | Valkey / Redis | any hosted Valkey or Redis |
| Files | A private Hugging Face dataset | Hugging Face |
| AI | Any OpenAI-compatible API (Groq, OpenRouter, Gemini and others) | your providers |

```
Browser ──> Cloudflare Worker (React app)
                │  /api/*
                ▼
         FastAPI on Hugging Face Spaces
         ├── auth, roles, permissions, audit
         ├── invoices, projects, status, shared views, pages, databases
         ├── AI gateway ──> any OpenAI-compatible provider
         ├── Postgres (mirrors of Teable records, pages, logs)
         └── Valkey (rate limits, caches)
Teable <──> FastAPI   (webhook on change, plus 30-second and 5-minute sync)
```

---

## Running it locally

You need Python 3.11, Node 20+, a Postgres database, and a Teable workspace with your tables. Valkey/Redis is optional for local work.

```bash
git clone https://github.com/mayukhworks1/fintrack-app.git
cd fintrack-app

# Backend
cd backend
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
cp .env.example .env          # fill in the values (see below)
APP_ENV=development uvicorn app.main:app --reload --port 8000

# Frontend (in another terminal)
cd frontend
npm install
echo "VITE_API_URL=http://localhost:8000" > .env.local
npm run dev                   # http://localhost:5173
```

Database migrations run automatically when the backend starts.

### Main settings (`backend/.env`)

| Variable | What it is |
|---|---|
| `APP_SECRET` | Signs sign-in tokens. Generate with `openssl rand -base64 48`. Required in production. |
| `POSTGRES_URL` | Postgres connection string. |
| `VALKEY_URL` | Valkey or Redis URL (optional; rate limits fail open without it). |
| `TEABLE_API_TOKEN`, `TEABLE_BASE_URL` | Access to your Teable workspace. |
| `FRONTEND_URL` | Origin(s) of the web app, for CORS. |
| `BREVOAPIKEY` | Sends sign-in, invite and alert emails. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in (optional). |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY` | Optional fallback AI keys. Normally keys are added in **Admin → AI gateway**. |

Every setting is described in [`backend/.env.example`](backend/.env.example) and [`frontend/.env.example`](frontend/.env.example).

> **Current limitation:** FinTrack expects Teable tables shaped like the ones it was built with (projects, invoices, status). A setup script and sample data, so a new team can start from scratch, are the next thing on the roadmap.

---

## Deploying

- **Frontend:** connect the repository to Cloudflare Workers (configuration in `wrangler.jsonc`). Every push to `main` builds and deploys in about a minute.
- **Backend:** a Docker Space on Hugging Face (`backend/Dockerfile`). The `deploy-backend.yml` workflow pushes it after CI passes. Set the variables above as Space secrets.
- **Keep-alive:** `keepalive.yml` pings the backend so a free Space does not sleep.

## Tests

```bash
cd backend && pytest -q        # ~2,450 tests; Postgres tests start a throwaway server if PostgreSQL is installed
cd frontend && npx vitest run  # ~1,650 tests
```

CI runs both suites and a production build on every push and pull request.

---

## Project layout

```
backend/
  app/routers/      API endpoints (invoices, projects, pages, databases, AI gateway, admin…)
  app/services/     business logic, Teable and Postgres access, AI gateway
  migrations/       Alembic revisions (applied at startup)
  tests/
frontend/
  src/pages/        screens
  src/components/   shared UI, the page editor, databases, sheets
  worker/           the Cloudflare Worker (link previews for shared pages)
docs/               backups, incident response
```

## Roadmap

- One-command setup for new teams: create the Teable tables, load sample data.
- Move company-specific defaults into settings.
- A contributor guide and API documentation.
- More accessibility and mobile polish.

## Contributing

Issues and pull requests are welcome. For a change of any size, please open an issue first to talk it through. Run both test suites before opening a pull request.

## Security

Please report security problems privately to the maintainer through GitHub, not in a public issue. How incidents are handled is described in [docs/INCIDENT_RESPONSE.md](docs/INCIDENT_RESPONSE.md).

## License

[MIT](LICENSE) © 2026 Mayukh Jain
