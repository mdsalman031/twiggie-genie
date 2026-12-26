# Twiggy Genie — Architecture

The organizer dataset files are kept unchanged, with the original `README.md` preserved at `data/organizer-README.md` and baseline SHA-256 digests recorded in `data/generated/organizer-sha256.json`. Run `npm run verify:data` to verify checksums, ID ranges, record counts, relationships, and the six supported cities.

## Architecture Diagram

```mermaid
flowchart LR
  Web["React/Vite Web App\n(apps/web)"] -->|"SSE /api/chat & REST"| API["Fastify Commerce API\n(apps/api)"]
  Client["MCP Client\n(Inspector / Cursor / Claude)"] -->|"Streamable HTTP /mcp\nBearer token"| MCP["Stateless MCP Server\n(apps/api/src/mcp.ts)"]
  API --> Agent["Gemini Agent\n(apps/api/src/agent.ts)"]
  Agent -->|"Streamable HTTP /mcp"| MCP
  MCP -->|"Authenticated HTTP fetch"| API
  API --> Core["Shared Domain Rules\n(packages/core)"]
  API --> DB[("PostgreSQL\n(Prisma)")]
  API -->|"Optional 2.5s timeout"| Weather["Open-Meteo API"]
  Agent --> Gemini["Gemini API\n(@google/genai)"]
```

## Data Model

Defined in `prisma/schema.prisma` with checked-in migrations:

| Model | Purpose | Key Relations / Constraints |
| --- | --- | --- |
| `User` | Authenticated or evaluation account | Has one `Profile`, `Cart`; many `ApiToken`, `Order`, `Confirmation`, `ChatSession`, `GroupInvite`. |
| `Profile` | Saved `diet`, `allergens`, `city`, coordinates, `budget`, `address` | `userId` unique. Updates invalidate outstanding confirmations. |
| `ApiToken` | Opaque bearer/cookie sessions | Stores SHA-256 `tokenHash`, `expiresAt`, `revokedAt`, `isEvaluation`. |
| `Restaurant` | 120 catalog restaurants across 6 cities | `isOpen`, coordinates, rating, cuisine, `rawData`. |
| `Dish` | 3,000 catalog dishes (25 per restaurant) | `vegType`, `jainFriendly`, `spiceLevel`, `allergens`, `price`, `prepMinutes`, `available`. |
| `Cart` / `CartItem` | Single-restaurant user-owned cart | `Cart.userId` unique; `@@unique([cartId, dishId])`; versioned for conflict checks. |
| `Confirmation` | Server-side preview snapshot for `place_order` | Bound to `userId`, `cartSnapshot`, `profileSnapshot`, `total`, `overBudget`, 10-min `expiresAt`, single-use `usedAt`. |
| `Order` / `OrderEvent` | Immutable order snapshot & lifecycle log | `confirmationId` unique; status advances `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (or `CANCELLED`). |
| `ChatSession` | Multi-turn conversation state & pending confirmation metadata | Scoped to `userId`; trimmed to last 80 messages. |
| `GroupInvite` | Shareable read/add-only invite for a host's cart | Stores SHA-256 `tokenHash`, 4-hour `expiresAt`, `revokedAt`; host rules still apply. |

## Key Trade-offs

- **Stateless MCP over HTTP fetch:** Creating a fresh MCP server per request works cleanly on serverless Vercel functions without sticky sessions, at the cost of a small per-request setup overhead and an extra local/public HTTP hop.
- **Serializable transactions for checkout:** `preview_order` and `place_order` run with `Serializable` isolation + row locks (`FOR UPDATE`) and retry on `P2034` conflicts. That eliminates race conditions (double-use confirmations, stale prices) while slightly increasing latency on remote PostgreSQL.
- **Fail-closed allergen checks:** Missing or unrecognized allergen metadata is conservatively rejected rather than assumed safe. This can filter out valid dishes when metadata is incomplete, but prevents allergen violations.
- **Time-derived order lifecycle:** Status transitions (`0s / 10s / 30s / 60s / 120s`) are computed on read/stream inside transactions instead of relying on background cron workers, making deployment simpler on serverless infrastructure.
- **Best-effort weather lookup:** Open-Meteo is queried with a 2.5s timeout and no API key, falling back cleanly to IST time-of-day picks if unavailable.

## Codebase Overview

- **`packages/core`** — Shared domain rules: dietary and allergen eligibility, restaurant search, ETA calculation (`prep_minutes` + `5 + ceil((haversineKm / 25) * 60)`), text sanitization, and pricing (`₹30` delivery below `₹500`, `5%` rounded tax, `maxSubtotalForTotalBudget`). Explicit diet filters narrow results without weakening saved profile restrictions. Allergen checks cover documented aliases plus name/description matching and fail closed when metadata is missing or unrecognized.
- **`prisma/schema.prisma`** — PostgreSQL schema and checked-in migrations for users, profiles, hashed API tokens, catalog rows, carts, confirmations, order snapshots/events, chat sessions, and scoped group invites.
- **`scripts/seed.ts`** — Checks organizer file integrity and inserts missing catalog records without overwriting or deleting existing rows.
- **`apps/api`** — Fastify service exposing auth, profile, preference memory, time/weather suggestions, restaurant/menu discovery, cart, group ordering, order lifecycle/SSE, eval token, `/mcp`, and `/api/chat`. Order placement runs in a serializable transaction and revalidates live restaurant status, cart snapshot, profile restrictions, prices, budget acknowledgement, and single-use confirmation IDs.
- **`apps/api/src/features.ts`** — Pure helpers for past-order preference memory (`buildPreferenceMemory`), IST meal-slot classification (`getTimeOfDayContext`), optional Open-Meteo weather lookup (`fetchCityWeather` with graceful fallback), and restriction-compliant contextual suggestions (`buildContextualSuggestions`).
- **`apps/api/src/mcp.ts`** — Stateless Streamable HTTP MCP server exposing 8 commerce tools with typed Zod input and output schemas. Each request builds a fresh MCP server instance for serverless compatibility and dispatches to the authenticated REST routes over HTTP fetch.
- **`apps/api/src/agent.ts`** — Gemini agent (`/api/chat`) streaming replies and real MCP tool activity over SSE. Caps tool calls at 10 per turn, injects saved profile context plus preference memory and IST meal slot, wraps catalogue tool results inside a `catalogue_json` trust boundary, blocks same-turn placement, checks explicit order/cancel intent, and validates user-provided delivery addresses.
- **`apps/web`** — React/Vite client with sign-up/sign-in, streaming chat with expandable tool traces, inline cart quantity controls, shareable group-order view (`/?group=<token>`), Hindi/Hinglish speech-to-text and Web Speech TTS (`Auto-speak` + per-message `Listen`), contextual suggestions, preference memory shortcuts, explicit confirmation cards, and live order tracking with a 5-step progress bar.

## Local Setup

Requirements: Node.js 22.x and PostgreSQL.

1. Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `DIRECT_URL`, `GEMINI_API_KEY`, and `SESSION_SECRET`.
2. Run `npm install`.
3. Run `npm run db:generate` and `npm run db:migrate:dev`.
4. Run `npm run seed`.
5. Run `npm run start:api` and `npm run dev:web` in separate terminals.
6. Open `http://localhost:5173`.

Use `npm run db:migrate:deploy` in deployed environments. Seeding is additive and safe to rerun.

## Environment Variables

- `DATABASE_URL` — Pooled PostgreSQL connection string.
- `DIRECT_URL` — Direct PostgreSQL connection string for Prisma migrations.
- `GEMINI_API_KEY` — Google AI Studio key for `/api/chat`.
- `GEMINI_MODEL` — Function-calling Gemini model (default: `gemini-3.5-flash-lite`).
- `MCP_BASE_URL` — Public Streamable HTTP MCP URL ending in `/mcp`.
- `PORT` — API port (default: `3000`).
- `WEB_ORIGIN` — Allowed browser origin (default: `http://localhost:5173`).
- `TOKEN_TTL_SECONDS` — Bearer token lifetime (default: `86400`).
- `ALLOW_EVAL_TOKEN` — Set to `true` to enable `POST /api/eval/token` against remote databases.
- `DISABLE_WEATHER_FETCH` — Set to `true` to skip Open-Meteo lookups and use time-of-day suggestions only.
- `VITE_API_URL` — Frontend API base URL (default: `http://localhost:3000`).
- `EVAL_API_URL`, `EVAL_INPUT_USD_PER_MILLION`, `EVAL_OUTPUT_USD_PER_MILLION` — Live eval target URL and explicit token pricing rates.

Never place server secrets in `VITE_*` variables.

## Vercel Deployment

The web client and API deploy as two Vercel projects from the same repository:

1. **Web project:** Root directory `.`. The root `vercel.json` builds `apps/web`.
2. **API project:** Root directory `apps/api`, Node 22.x runtime, workspace access enabled. Attach PostgreSQL (e.g. Neon) and set `DATABASE_URL`, `DIRECT_URL`, `GEMINI_API_KEY`, `WEB_ORIGIN`, and `MCP_BASE_URL` (e.g. `https://twiggie-genie-api.vercel.app/mcp`). Set `ALLOW_EVAL_TOKEN=true` if remote evaluation tokens are needed.
3. Run `npm run db:migrate:deploy` and `npm run seed` against the target database.
4. Set `VITE_API_URL` on the web project to the API production URL (no trailing slash) and redeploy.

## Endpoints

- `GET /healthz`
- `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET/PATCH /api/profile`, `GET /api/profile/memory`
- `GET /api/suggestions`
- `GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`
- `GET /api/cart`, `POST /api/cart/items`, `DELETE /api/cart/items/:dishId`, `DELETE /api/cart`
- `POST /api/group/invites`, `GET /api/group/invites`, `DELETE /api/group/invites/:id`
- `GET /api/group/:token`, `POST /api/group/:token/items`
- `POST /api/orders/preview`, `POST /api/orders/place`, `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/stream`, `POST /api/orders/:id/cancel`
- `POST /api/eval/token`
- `POST /api/chat`, `POST /mcp` (`GET /mcp` returns `405`)

## Evaluation

- `npm run eval:mock` runs all 40 organizer intents deterministically against the shared catalog, diet, allergen, and menu-price logic without calling Gemini or PostgreSQL.
- `npm run eval:live -- --confirm-live` runs end-to-end against a running API and writes `reports/evaluation/live-latest.{json,md}`. Provider token usage is recorded when returned; missing usage falls back to a 4 chars/token estimate. Cost is calculated only from explicitly supplied rates.

## Limitations

- Order lifecycle SSE has no automated reconnect/timing suite yet.
- Live weather suggestions depend on Open-Meteo reachability and fall back cleanly to IST time-of-day picks on timeout or failure.
- GitHub Actions CI validates install, Prisma generation, typecheck, tests, dataset integrity, and the web build on Node 22.
