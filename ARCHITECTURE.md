# Twiggy Genie architecture and implementation status

The organizer-provided dataset files and root `README.md` are immutable. Their
baseline SHA-256 digests are recorded in `data/generated/organizer-sha256.json`.
Run `npm run verify:data` to check byte integrity, stable ID ranges, source
record counts, restaurant/dish relationships, and the six supported cities.

## Implemented

- `packages/core` contains shared catalog eligibility, dietary and allergen
  filtering, restaurant discovery, ETA calculations, text sanitation, and
  pricing rules. Explicit diet filters narrow results without weakening saved
  profile restrictions; non-vegetarian filters match non-vegetarian dishes.
- `prisma/schema.prisma` and checked-in migrations define PostgreSQL users,
  profiles, hashed API tokens, catalog data, user-owned carts, confirmations,
  immutable order snapshots/events, chat sessions, and scoped group invites.
- `scripts/seed.ts` verifies organizer files and inserts missing catalog rows
  without deleting or overwriting existing records.
- `apps/api` provides Fastify authentication, profile, restaurant/menu, cart,
  order preview/place/list/track/cancel, lifecycle SSE, and health endpoints.
  Cart and order operations enforce ownership, dietary/allergen constraints,
  restaurant consistency, budget acknowledgement, confirmation expiry, and
  single-use confirmation.
- `/mcp` is an authenticated Streamable HTTP MCP server exposing eight
  commerce tools. Tools reuse the REST handlers and shared domain rules.
- `/api/chat` streams Gemini-backed assistant output and real MCP tool activity
  over SSE. A turn is limited to ten tool calls; placing an order requires an
  explicit confirmation in a later user turn, and over-budget orders require
  a separate acknowledgement. Restaurant searches require a city explicitly
  named by the user; the assistant must ask rather than guess one.
- `apps/web` is a responsive React/Vite client with sign-up/sign-in, chat,
  editable Hindi/Hinglish voice transcripts when supported by the browser,
  visible tool traces, cart and price breakdown, preference editing, explicit
  confirmation, and live order tracking.

## Local setup

Requirements: Node.js 20.19+ and PostgreSQL.

1. Copy `.env.example` to `.env` and set `DATABASE_URL` and a unique
   `SESSION_SECRET`. Keep `.env` private; it is ignored by Git.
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
- `GEMINI_API_KEY`: Google AI Studio API key for `/api/chat`.
- `GEMINI_MODEL`: Gemini model with function-calling support (defaults to
  `gemini-3.5-flash-lite`).
- `PORT`: API listen port (defaults to `3000`).
- `WEB_ORIGIN`: allowed browser origin (defaults to `http://localhost:5173`).
- `TOKEN_TTL_SECONDS`: API token lifetime configuration.
- `VITE_API_URL`: frontend API base URL (defaults to `http://localhost:3000`).
- `SESSION_SECRET`: retained in setup configuration, but the current API uses
  opaque hashed tokens and an HttpOnly session cookie rather than signing
  sessions with this value.

Never put API secrets in `VITE_*` variables; Vite variables are bundled into
browser code.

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
  output, deployment configuration, and an external MCP client/Inspector
  check remain future work.
- GitHub Actions CI runs dependency installation, Prisma client generation,
  type-checking, tests, organizer-data verification, and the web production
  build.
- MCP session state is held in process memory; multi-instance deployment needs
  shared session storage or sticky routing.
- Order lifecycle SSE has focused implementation but has not had a
  comprehensive timing/reconnect test.
