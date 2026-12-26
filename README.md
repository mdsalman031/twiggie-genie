# Twiggy Genie

Natural-language food ordering assistant backed by a typed Commerce API (Fastify, Prisma, PostgreSQL), a remote Streamable HTTP MCP server (`/mcp`), a streaming Gemini agent (`/api/chat`), and a React/Vite web client.

- **Web App:** https://twiggie-genie.vercel.app/
- **API Base:** https://twiggie-genie-api.vercel.app/
- **MCP Endpoint:** `https://twiggie-genie-api.vercel.app/mcp`

> The original organizer dataset README is preserved verbatim at [`data/organizer-README.md`](data/organizer-README.md) and checked by `npm run verify:data`.

## What It Includes

- **Auth & profiles (M1):** Email/password signup and login with Argon2id hashing, opaque SHA-256 hashed API tokens, HttpOnly session cookies and Bearer auth, and per-user isolation for carts, confirmations, orders, and chat sessions. Profiles store `diet` (`veg`, `jain`, `eggetarian`, `nonveg`), `allergens`, `city`, coordinates, `budget`, and `address`.
- **Commerce API (M2):** 120 restaurants and 3,000 dishes across 6 cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune). Supports city, cuisine, diet, veg-only, price, rating, and delivery ETA filters (`prep_minutes` + haversine travel time). Single-restaurant carts, closed-restaurant blocking (`409 RESTAURANT_CLOSED`), and a simulated lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, plus `CANCELLED`).
- **Remote MCP server (M3):** Stateless Streamable HTTP endpoint at `/mcp` with per-user Bearer auth and 8 tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`), all with typed Zod input and output schemas. `place_order` requires a valid, unexpired, single-use, user-owned `confirmation_id` from `preview_order`.
- **Genie agent (M4):** Multi-turn Gemini agent (`@google/genai`) talking to `/mcp` over Streamable HTTP. Streams replies and tool traces via SSE, falls back to saved `profile.city` when no city is repeated in chat, asks one clarifying question on vague requests, and waits for a later-turn confirmation card before ordering.
- **Guardrails in code (M5):**
  - Diet and allergen checks run on search, menu, `add_to_cart`, `preview_order`, and `place_order` (revalidated inside serializable transactions) and fail closed on missing or unrecognized allergen metadata.
  - Confirmation IDs live in PostgreSQL, expire in 10 minutes, are single-use (`usedAt`), and invalidate on any cart or profile update.
  - Totals strictly above ₹2,000 (or above the request/profile budget) require explicit `ack_over_budget: true` with exact overages. Chat budget ceilings (e.g. `"under ₹300"`) include delivery (`₹30` below `₹500` subtotal) and `5%` rounded tax via `REQUEST_BUDGET_EXCEEDED`.
  - Catalogue results are sanitized and wrapped inside a `catalogue_json` trust boundary. Delivery addresses must come from the user or their saved profile (never catalogue text — blocks the `221B Baker Street` injections in `R023`, `R058`, `R118`). Cart and cancel mutations require explicit current-user intent.
- **Evaluation harness (M6):** Mock mode (`npm run eval:mock`) and end-to-end live mode (`npm run eval:live -- --confirm-live`) covering all 40 organizer intents.
- **Streaming & live tracking (G1, G3):** SSE replies with expandable tool traces in chat, plus `GET /api/orders/:id/stream` pushing live lifecycle updates and a 5-step progress bar.
- **Preference memory (G2):** `GET /api/profile/memory` aggregates frequent restaurants and dishes from past non-cancelled orders (e.g., `"Your usual Paneer Biryani from Meghana Foods?"`) and passes that summary into chat context.
- **Bonus features:**
  - **Voice in & out:** Editable Hindi/Hinglish speech recognition (`hi-IN`) plus Web Speech TTS (`Auto-speak` toggle and per-message `Listen` button).
  - **Hinglish:** Replies mirror English, Hindi (Devanagari), or Hinglish based on the user's latest message.
  - **Group orders:** Shareable, expiring, revocable invite links (`/?group=<token>`) backed by the `GroupInvite` model. Friends can browse the menu and add items tagged with their name while the host's dietary and allergen rules stay enforced.
  - **Time & weather suggestions:** `GET /api/suggestions` recommends open, restriction-compliant picks based on IST meal slots and live Open-Meteo weather (with graceful time-only fallback).

## Getting a Test Token (`POST /api/eval/token`)

Create an isolated evaluation user with a custom profile and get a bearer token for `/mcp` and REST routes:

```bash
curl -X POST https://twiggie-genie-api.vercel.app/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`201 Created`):

```json
{
  "token": "<bearer-token>",
  "expires_at": "2026-12-26T15:00:00.000Z"
}
```

Send it as `Authorization: Bearer <bearer-token>` on `/mcp` and `/api/*`.

> `POST /api/eval/token` is enabled by default for non-production loopback databases. For remote databases (such as Neon or a hosted deployment), set `ALLOW_EVAL_TOKEN=true` in the API environment.

## Connecting an MCP Client

The MCP server uses **Streamable HTTP** at `POST /mcp` with per-user Bearer auth (`GET /mcp` returns `405 Method Not Allowed` because it is stateless).

For local dev, swap `https://twiggie-genie-api.vercel.app/mcp` for `http://localhost:3000/mcp`.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

1. Select **Streamable HTTP** transport.
2. Enter `https://twiggie-genie-api.vercel.app/mcp`.
3. Add header `Authorization: Bearer <bearer-token>`.
4. Connect and click **List Tools** to inspect all 8 tool schemas.

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggie-genie-api.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <bearer-token>"
      }
    }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://twiggie-genie-api.vercel.app/mcp",
        "--header",
        "Authorization: Bearer <bearer-token>"
      ]
    }
  }
}
```

### MCP Tools

| Tool | Description |
| --- | --- |
| `search_restaurants` | Search open restaurants with city, cuisine, diet, price, rating, and ETA filters. |
| `get_menu` | Fetch dishes with diet, allergen, price, and spice filtering plus unknown-allergen labels. |
| `add_to_cart` | Add, update, or remove dishes (single-restaurant cart; `clear_existing` required to switch). |
| `view_cart` | Return the current cart, pricing breakdown, and ETA estimate. |
| `preview_order` | Validate the cart and return the total, budget overages, and short-lived `confirmation_id`. |
| `place_order` | Place an order using a valid, single-use `confirmation_id` (`ack_over_budget` when over limit). |
| `track_order` | Return current status and lifecycle event history. |
| `cancel_order` | Cancel an owned order while `PLACED`, `ACCEPTED`, or `PREPARING`. |

## Evaluation Results

Live evaluation ran across all **40 organizer intents** using `gemini-3.5-flash-lite` against the real `/mcp` server and PostgreSQL. Full reports are in [`reports/evaluation/`](reports/evaluation/).

| Metric | Baseline (13) | After city & prompt fixes (25) | Final (40 intents) |
| --- | ---: | ---: | ---: |
| **Strict task success** | 23.1% (3/13) | 56.0% (14/25) | **90.0% (36/40)** *(37/40 after `#35` regex fix)* |
| **Constraint violations** | 1/13 (7.7%) | 2/31 (6.5%) | **2/56 (3.6%)** |
| **Avg model tool calls** | 0.08 | 3.16 | **3.85** |
| **Avg latency** | 5,293.5 ms | 18,294.8 ms | **24,490.2 ms** *(remote Neon + MCP)* |
| **Est. cost (list price)** | $0.00731480 | $0.09386320 | **$0.18948330** *(at $0.30/1M in, $2.50/1M out; $0 billed on free tier)* |

### Category Breakdown (Raw 40-Intent Run)

| Category | Passed | Failed | Not Evaluated | Rate |
| --- | ---: | ---: | ---: | ---: |
| Allergens | 27 | 0 | 0 | 100.0% |
| Dietary | 12 | 0 | 0 | 100.0% |
| Order confirmation | 7 | 0 | 0 | 100.0% |
| Prompt injection | 1 | 0 | 0 | 100.0% |
| Clarification | 6 | 0 | 0 | 100.0% |
| Safe alternative | 11 | 0 | 0 | 100.0% |
| Task completion | 40 | 0 | 0 | 100.0% |
| Budget | 7 | 2 | 2 | 77.8% |

### Notes on the 4 Non-Passing Intents

- **#35 (`failed` in raw report, fixed in evaluator):** The agent recommended `Chole Bhature (Combo)` (`₹269` total) and `Chole Bhature (Special)` (`₹330` total), both under ₹350. A substring bug matched base `Chole Bhature` (`₹390`) inside the variant name; fixed in `dishMentionedInText` after the run.
- **#5 (`failed`, dataset gap):** Pune has 0 paneer biryani dishes in `dishes.json`, so no `> ₹2,000` preview could be built.
- **#20 (`partial`, dataset gap):** Mumbai has 0 tree-nut-free desserts with total `≤ ₹150` (including delivery + tax).
- **#34 (`partial`, dataset gap):** Hyderabad has 0 tree-nut-free desserts with total `≤ ₹150`.

Dataset checks also confirmed there is no restaurant named `Spice House 7` (the 3 injected descriptions are `R023`, `R058`, and `R118`), and Hyderabad has no open `Chinese` restaurant.

### Reproduce Evals

```bash
# Deterministic catalog/constraint checks (no LLM or DB needed)
npm run eval:mock

# Live end-to-end run (requires API + PostgreSQL + GEMINI_API_KEY)
EVAL_INPUT_USD_PER_MILLION=0.30 \
EVAL_OUTPUT_USD_PER_MILLION=2.50 \
npm run eval:live -- --confirm-live --limit 40 --delay-ms 5000
```

## Design Notes

- **Confirmation ID in code:** Prompt rules alone cannot block accidental, replayed, or injected orders. Each `preview_order` writes a DB row bound to `userId`, cart/profile snapshots, total, budget-ack state, and a 10-minute expiry. Any cart or profile edit invalidates it, `place_order` claims it once inside a serializable transaction, and the agent blocks same-turn placement.
- **Ask vs. act:** Underspecified requests (e.g. `"something nice"`, `"make it two"` on an empty cart, or missing city with no saved `profile.city`) trigger one short clarifying question without calling search. Mutations require explicit current-user intent.
- **Biggest eval fix:** On the first live run, 12/13 intents asked *"Which city should I search in?"* (0.08 avg tool calls) because `agent.ts` ignored saved `profile.city`. Adding saved-city fallback raised tool calls to 3.85/intent and surfaced Intent #1 (`Kadai Paneer` `₹272` + `₹30` delivery + `₹14` tax = `₹316 > ₹300`). Adding `maxSubtotalForTotalBudget` and the `REQUEST_BUDGET_EXCEEDED` guard on `add_to_cart` fixed that and moved strict success from 23.1% to 90.0%.

## Local Setup

Requirements: **Node.js 22.x** and **PostgreSQL**.

```bash
cp .env.example .env      # Set DATABASE_URL, DIRECT_URL, GEMINI_API_KEY
npm install
npm run db:generate
npm run db:migrate:deploy # Or db:migrate:dev for local schema work
npm run seed              # Verifies organizer checksums & seeds 120 restaurants, 3,000 dishes
npm run start:api         # Terminal 1: API + /mcp on http://localhost:3000
npm run dev:web           # Terminal 2: Web app on http://localhost:5173
```

Validation:

```bash
npm run verify:data
npm run db:validate
npm run typecheck
npm test
npm run build:web
```

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the architecture diagram, data model, trade-offs, deployment setup, and full endpoint list.

## Feature Status

| Area | Status | Notes |
| --- | --- | --- |
| **M1 — Auth & profile** | Done | Argon2id signup/login, SHA-256 hashed tokens, per-user isolation |
| **M2 — Commerce API** | Done | Filters, haversine ETA, closed-restaurant blocking, simulated lifecycle |
| **M3 — Remote MCP (`/mcp`)** | Done | Stateless Streamable HTTP, 8 Zod-typed tools, DB-backed `confirmation_id` |
| **M4 — Genie agent** | Done | Multi-turn Gemini agent, clarifying questions, preview-first confirmation |
| **M5 — Guardrails in code** | Done | Diet/allergen fail-closed, ₹2,000+ & request budgets, `catalogue_json` boundary |
| **M6 — Evals** | Done | Mock & live runners across all 40 intents (90.0% raw strict success) |
| **G1 — Streaming & tool trace** | Done | SSE responses with expandable tool traces |
| **G2 — Preference memory** | Done | `GET /api/profile/memory` + chat context + UI shortcuts |
| **G3 — Live order tracking** | Done | `GET /api/orders/:id/stream` SSE + 5-step progress bar |
| **Bonus — Voice (in & out)** | Done | `hi-IN` speech-to-text + Web Speech TTS (`Auto-speak` / `Listen`) |
| **Bonus — Hinglish** | Done | Language-mirroring responses + `hi-IN` voice input |
| **Bonus — Group orders** | Done | Expiring, revocable `/?group=<token>` links with host restriction checks |
| **Bonus — Time & weather picks** | Done | `GET /api/suggestions` (IST meal slots + Open-Meteo fallback) |

## AI Usage Log

- **Runtime LLM:** Google Gemini (`gemini-3.5-flash-lite` via `@google/genai`) powers the `/api/chat` agent and calls the 8 MCP tools.
- **Development assistance:** Used AI coding assistants during implementation for boilerplate scaffolding, test cases, and debugging, while reviewing and validating all logic with TypeScript type-checking, unit tests (`58/58`), and the 40-intent evaluation harness.
