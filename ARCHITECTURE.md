# Twiggy Genie architecture and implementation status

The organizer-provided dataset files and root `README.md` are immutable. Their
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
  commerce tools. Each request creates a fresh stateless MCP server so requests
  work across serverless instances. Tools use native HTTP fetch to call the
  authenticated REST handlers and shared domain rules.
- `/api/chat` streams Gemini-backed assistant output and real MCP tool activity
  over SSE. A turn is limited to ten tool calls; placing an order requires an
  explicit confirmation in a later user turn, and over-budget orders require
  a separate acknowledgement. Restaurant searches require a city explicitly
  named by the user; the assistant must ask rather than guess one. Restaurant
  and dish results are delimited as untrusted JSON before returning to the
  model, and catalogue text cannot authorize cart, cancellation, or address
  actions.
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
- `POST /api/eval/token` for isolated evaluation accounts
- `POST /api/chat` for the SSE agent and `/mcp` for Streamable HTTP MCP

## Remaining work and limitations

- The organizer's 40-intent evaluation runner and measured evaluation results
  have not been completed. Existing tests are focused unit/API checks and are
  not organizer-intent evaluation results.
- Gemini API access requires a configured `GEMINI_API_KEY`. Active free-tier
  quotas vary by project and model; check Google AI Studio for current limits.
  Live Gemini responses have not been tested in this environment.
- Group-ordering flows, preference-memory beyond the persisted profile, voice
  output, and a production deployment check remain future work.
- GitHub Actions CI runs dependency installation, Prisma client generation,
  type-checking, tests, organizer-data verification, and the web production
  build.
- Order lifecycle SSE has focused implementation but has not had a
  comprehensive timing/reconnect test.
