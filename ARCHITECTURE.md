# Twiggy Genie architecture and implementation status

The organizer-provided dataset files are immutable and the original organizer
`README.md` is preserved verbatim at `data/organizer-README.md`. Their
baseline SHA-256 digests are recorded in `data/generated/organizer-sha256.json`.
Run `npm run verify:data` to check byte integrity, stable ID ranges, source
record counts, restaurant/dish relationships, and the six supported cities.

## Implemented

- `packages/core` contains shared catalog eligibility, dietary and allergen
  filtering, restaurant discovery, ETA calculations, text sanitation, and
  pricing rules. Explicit diet filters narrow results without weakening saved
  profile restrictions; VEG, EGG, and NONVEG remain distinct. Allergen
  exclusions apply documented aliases and name/description checks, and
  conservatively reject dishes with missing or unrecognized allergen metadata.
  Menu results label missing allergen information as unknown and identify
  matching dishes withheld by an active allergen restriction; those dishes
  remain ineligible for cart and order operations.
- `prisma/schema.prisma` and checked-in migrations define PostgreSQL users,
  profiles, hashed API tokens, catalog data, user-owned carts, confirmations,
  immutable order snapshots/events, chat sessions, and scoped group invites.
- `scripts/seed.ts` verifies organizer files and inserts missing catalog rows
  without deleting or overwriting existing records.
- `apps/api` provides Fastify authentication, profile, restaurant/menu, cart,
  order preview/place/list/track/cancel, lifecycle SSE, and health endpoints.
  Cart and order operations enforce ownership, dietary/allergen constraints,
  restaurant consistency, budget acknowledgement, confirmation expiry, and
  single-use confirmation. Order placement revalidates the live restaurant,
  cart, profile, dietary/allergen constraints, and price snapshot. Cart/profile
  mutations invalidate outstanding confirmations; totals strictly above
  ₹2,000 or the applicable request/profile budget require separate
  acknowledgement with exact overages.
- `/mcp` is an authenticated Streamable HTTP MCP server exposing eight
  commerce tools with typed Zod input and output schemas. Each request creates
  a fresh stateless MCP server so requests work across serverless instances.
  Tools use native HTTP fetch to call the authenticated REST handlers and
  shared domain rules.
- `/api/chat` streams Gemini-backed assistant output and real MCP tool activity
  over SSE. A turn is limited to ten tool calls; placing an order requires an
  explicit confirmation in a later user turn, and over-budget orders require
  a separate acknowledgement. Explicit budget ceilings in chat account for
  delivery and tax via `maxSubtotalForTotalBudget` and `REQUEST_BUDGET_EXCEEDED`.
  Restaurant searches use a city explicitly named by the user or fall back to
  the saved `profile.city`; the assistant must ask rather than guess when
  neither is present. Restaurant and dish results are delimited as untrusted
  JSON before returning to the model, and catalogue text cannot authorize cart,
  cancellation, or address actions.
- `apps/web` is a responsive React/Vite client with sign-up/sign-in, chat,
  editable Hindi/Hinglish voice transcripts when supported by the browser,
  visible tool traces, cart and price breakdown, preference editing, explicit
  confirmation, and live order tracking.

## Local setup

Requirements: Node.js 22.x and PostgreSQL. The API requires Node 22 because
its Fastify request-injection dependency uses the ESM-only `cookie` 2 package.

1. Copy `.env.example` to `.env` and set `DATABASE_URL`, `DIRECT_URL`, and a
   unique `SESSION_SECRET`. For local PostgreSQL, both database URLs can match.
   Keep `.env` private; it is ignored by Git.
2. Run `npm install`.
3. Run `npm run db:generate` and `npm run db:migrate:dev`.
4. Run `npm run seed`.
5. Run `npm run start:api` and, in another terminal, `npm run dev:web`.
6. Open `http://localhost:5173`. Run `npm run typecheck`, `npm test`, and
   `npm run build:web` to validate the workspaces.

`npm run db:migrate:deploy` applies checked-in migrations in deployment
environments. Seeding is additive and is not a production reset operation.

## Configuration

- `DATABASE_URL`: PostgreSQL connection string.
- `DIRECT_URL`: direct PostgreSQL connection used by Prisma migrations; it may
  match `DATABASE_URL` for local development.
- `GEMINI_API_KEY`: Google AI Studio API key for `/api/chat`.
- `GEMINI_MODEL`: Gemini model with function-calling support (defaults to
  `gemini-3.5-flash-lite`).
- `MCP_BASE_URL`: public Streamable HTTP MCP URL override, ending in `/mcp`.
- `PORT`: API listen port (defaults to `3000`).
- `WEB_ORIGIN`: allowed browser origin (defaults to `http://localhost:5173`).
- `TOKEN_TTL_SECONDS`: API token lifetime configuration.
- `VITE_API_URL`: frontend API base URL (defaults to `http://localhost:3000`).
- `SESSION_SECRET`: retained in setup configuration, but the current API uses
  opaque hashed tokens and an HttpOnly session cookie rather than signing
  sessions with this value.
- `EVAL_API_URL`: optional loopback API URL for live evaluation; defaults to
  `http://127.0.0.1:3000`.
- `EVAL_INPUT_USD_PER_MILLION` and `EVAL_OUTPUT_USD_PER_MILLION`: explicit
  rates required by live evaluation. Set these from the provider's current
  pricing for the configured model; the evaluator does not guess rates.

Never put API secrets in `VITE_*` variables; Vite variables are bundled into
browser code.

## Deploy the complete app on Vercel

The frontend and Fastify API are separate Vercel projects connected to this
same GitHub repository. PostgreSQL is provided by a Vercel Marketplace
integration; Vercel Postgres itself is no longer offered for new projects.

1. Import the repository as a Vercel project with the root directory `.`.
   The root `vercel.json` builds the Vite frontend. Deploy it once and note its
   production URL.
2. Import the same repository again as a second Vercel project. Set its root
   directory to `apps/api`, select the Fastify preset if Vercel does not detect
   it automatically, and allow files outside the root directory so the shared
   workspace package and root lockfile are available. The API's package
   manifest pins the deployment runtime to Node 22.x.
3. Add a PostgreSQL database through the Vercel Marketplace (Neon is one
   option) and connect it to the API project. Set `DATABASE_URL` to the
   provider's pooled connection string and `DIRECT_URL` to its direct
   connection string. Also set `GEMINI_API_KEY` and `WEB_ORIGIN` to the
   frontend's production origin from step 1. Do not set these secrets on the
   frontend project. Set `MCP_BASE_URL` to the public API URL ending in
   `/mcp` (for example, `https://twiggy-genie-api.vercel.app/mcp`), not to a
   deployment-specific Vercel URL.
4. Before deploying the API, put the provider's pooled connection string
   in `DATABASE_URL` and its direct connection string in `DIRECT_URL` in the
   ignored root `.env` file. Then run `npm run db:migrate:deploy` and
   `npm run seed` from the repository root. Seeding is additive and safe to
   rerun.
5. Deploy the API. Set `VITE_API_URL` in the frontend project's Production
   environment to the API's production URL (no trailing slash), then redeploy
   the frontend.

The API uses `VERCEL_PROJECT_PRODUCTION_URL` as its internal MCP host when
available. Set `MCP_BASE_URL` to the public API URL ending in `/mcp` if system
environment variables are unavailable; do not use a protected deployment-
specific URL. Configure Preview separately if you use preview deployments.

## Main endpoints

- `GET /healthz`
- `POST /api/auth/signup`, `POST /api/auth/login`,
  `POST /api/auth/logout`, `GET /api/auth/me`
- `GET/PATCH /api/profile`
- `GET /api/restaurants`, `GET /api/restaurants/:id`,
  `GET /api/restaurants/:id/menu`
- `GET /api/cart`, `POST /api/cart/items`, `DELETE /api/cart/items/:dishId`,
  `DELETE /api/cart`
- `POST /api/orders/preview`, `POST /api/orders/place`, `GET /api/orders`,
  `GET /api/orders/:id`, `GET /api/orders/:id/stream`,
  `POST /api/orders/:id/cancel`
- `POST /api/eval/token` for isolated evaluation accounts (enabled by default
  for non-production loopback databases, or via `ALLOW_EVAL_TOKEN=true`)
- `POST /api/chat` for the SSE agent and `/mcp` for Streamable HTTP MCP

## Organizer-intent evaluation

`npm run eval:mock` first verifies organizer file checksums and then loads and
executes all 40 original intents against the deterministic shared catalog,
diet/allergen, and menu-price filtering logic. It does not call Gemini, create
users, or touch the database. Its task-success rate is intentionally zero
unless a complete user-facing task was actually executed; language-model-only
checks are reported as not evaluated. Mock price checks cover menu-item price
filtering and are not represented as full order-total checks.

Live mode is separate and requires a loopback API, current explicit token
rates, and an affirmative flag. Start the API against a disposable local
PostgreSQL database, set the cost variables in the evaluation shell, and run:

```powershell
$env:EVAL_INPUT_USD_PER_MILLION = "your-current-input-rate"
$env:EVAL_OUTPUT_USD_PER_MILLION = "your-current-output-rate"
npm run eval:live -- --confirm-live
```

Use `--limit 1` for an initial smoke run. Live evaluation creates one temporary
evaluation account, resets its profile and cart for each intent, executes each
original prompt once in a fresh conversation, then revokes its API token. The
`POST /api/eval/token` route refuses production environments and non-loopback
database URLs. Account/chat records remain in that disposable local database;
the evaluator does not delete database data.

Both modes write machine-readable JSON and a Markdown summary under
`reports/evaluation/`, using distinct `mock-latest` and `live-latest` names.
Reports include source hash, expected and actual outcomes, per-check status,
failure reasons, category results, strict task success, constraint violations,
average model tool calls, latency, and cost methodology. Provider token usage
is used when available; the API labels missing provider usage estimates as
estimated at four characters per token. Monetary cost is only calculated when
explicit rates are supplied. Live checks are based on observable API/SSE
evidence and should be reviewed alongside the recorded traces.

## Remaining work and limitations

- Live M6 evaluation ran across all 40 organizer intents (see `README.md` and
  `reports/evaluation/live-latest.md`).
- Group-ordering flows, preference-memory beyond the persisted profile, voice
  output (TTS), and time/weather suggestions remain future work (bonus/G2).
- GitHub Actions CI runs on Node 22 with dependency installation, Prisma client
  generation, type-checking, tests, organizer-data verification, and the web
  production build.
- Order lifecycle SSE has focused implementation but has not had a
  comprehensive timing/reconnect test.
