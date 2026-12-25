# Twiggy Genie

Natural-language food ordering assistant backed by a typed **Commerce API** (Fastify + Prisma + PostgreSQL), a remote **Streamable HTTP MCP server** (`/mcp`), a streaming **Gemini agent** (`/api/chat`), and a responsive **React/Vite web client**.

- **Web App:** https://twiggie-genie.vercel.app/
- **API Base:** https://twiggie-genie-api.vercel.app/
- **MCP Endpoint:** `https://twiggie-genie-api.vercel.app/mcp`

> The original organizer dataset README is preserved verbatim at [`data/organizer-README.md`](data/organizer-README.md) and verified byte-for-byte by `npm run verify:data`.

## Features

- **M1 — Auth & profile**: Email/password sign-up and sign-in with Argon2id hashing, opaque SHA-256 hashed API tokens, HttpOnly cookies and Bearer auth, per-user isolation across carts, confirmations, orders, and chat sessions. Profile stores `diet` (`veg`, `jain`, `eggetarian`, `nonveg`), `allergens`, `city`, coordinates, `budget`, and `address`.
- **M2 — Commerce API**: 120 restaurants and 3,000 dishes across 6 cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune). Filters by city, cuisine, diet, veg-only, price, rating, and delivery ETA (`prep_minutes` + haversine travel time). Single-restaurant cart rules, closed-restaurant blocking, and a simulated lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, plus `CANCELLED`).
- **M3 — Remote MCP server (`/mcp`)**: Stateless Streamable HTTP MCP endpoint with per-user bearer auth and 8 tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`), all with typed Zod **input and output schemas**. `place_order` requires a valid, unexpired, single-use, user-owned `confirmation_id` from `preview_order`.
- **M4 — Genie agent (`/api/chat`)**: Multi-turn Gemini agent (`@google/genai`) talking to the live `/mcp` server over Streamable HTTP. Streams replies and tool traces via SSE, uses saved `profile.city` when no city is repeated in chat, asks clarifying questions on vague requests, and requires an explicit later-turn confirmation card before ordering.
- **M5 — Guardrails in code (not just prompt)**:
  - Diet and allergen enforcement on search, menu, `add_to_cart`, `preview_order`, and `place_order` (revalidated inside serializable transactions). Fails closed on missing/unrecognized allergen metadata.
  - Confirmation IDs are DB-backed, expire in 10 minutes, are single-use (`usedAt`), and invalidate on any cart or profile mutation.
  - Budget traps: totals strictly above `₹2,000` (plus request/profile budgets) require explicit `ack_over_budget: true` with exact overages; explicit chat budget ceilings (`"under ₹300"`, `"under ₹150"`) account for `₹30` delivery (< `₹500` subtotal) + `5%` tax via `REQUEST_BUDGET_EXCEEDED`.
  - Prompt injection defense: catalogue results are sanitized and wrapped inside a `catalogue_json` trust boundary, addresses must come from the user/profile (never catalogue text — blocks `221B Baker Street` injections in `R023`, `R058`, `R118`), and cart/cancel mutations require explicit current-user intent.
- **M6 — Reproducible evals**: Deterministic mock mode (`npm run eval:mock`) and end-to-end live mode (`npm run eval:live -- --confirm-live`) across all 40 organizer intents.

## Getting a Test Token (`POST /api/eval/token`)

Create an isolated evaluation user with a custom dietary/allergen/city/budget profile and receive a bearer token usable against `/mcp` and REST endpoints:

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

Use the token as `Authorization: Bearer <bearer-token>` on `/mcp` and `/api/*`.

> **Environment note**: `POST /api/eval/token` is enabled by default for non-production loopback databases. To enable it against a remote database (for example, Neon during local live evals or a hosted grading deployment), set `ALLOW_EVAL_TOKEN=true` in the API environment.

## Connecting a Real MCP Client

The MCP server uses **Streamable HTTP** at `POST /mcp` with per-user Bearer authentication (`GET /mcp` returns `405 Method Not Allowed` because the server is stateless).

For local development, replace `https://twiggie-genie-api.vercel.app/mcp` with `http://localhost:3000/mcp`. Replace `<bearer-token>` with a token from `POST /api/eval/token` or `/api/auth/login`.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

1. Set **Transport Type** to `Streamable HTTP`.
2. Set **URL** to `https://twiggie-genie-api.vercel.app/mcp`.
3. Add header `Authorization: Bearer <bearer-token>`.
4. Click **Connect** → **List Tools** to inspect all 8 tools and their input/output schemas.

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

Using `mcp-remote` for Streamable HTTP + Bearer header:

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

### Exposed MCP Tools

| Tool | Description |
| --- | --- |
| `search_restaurants` | Search open restaurants with city, cuisine, diet, price, rating, and ETA filters. |
| `get_menu` | Fetch restaurant dishes with diet/allergen/price/spice filtering and unknown-allergen labeling. |
| `add_to_cart` | Add, update, or remove dishes (single-restaurant cart; `clear_existing` consent required to switch). |
| `view_cart` | Return current cart items, price breakdown, and ETA estimate. |
| `preview_order` | Validate cart and return exact total, budget overages, and short-lived `confirmation_id`. |
| `place_order` | Place order with valid, unexpired, single-use `confirmation_id` (+ `ack_over_budget` if over budget). |
| `track_order` | Return current order status and lifecycle event history. |
| `cancel_order` | Cancel an owned order while `PLACED`, `ACCEPTED`, or `PREPARING`. |

## M6 Evaluation Results

Live evaluation ran against **all 40 organizer intents** using `gemini-3.5-flash-lite` over the real `/mcp` server and PostgreSQL database. Reports are checked in under [`reports/evaluation/`](reports/evaluation/).

### Iteration Progress (Baseline → Final)

| Metric | Baseline (13 unique) | After city & prompt fixes (25) | **Final 40-Intent Live Run** |
| --- | ---: | ---: | ---: |
| **Strict task success** | 23.1% (3/13) | 56.0% (14/25) | **90.0% (36/40)** *(37/40 after `#35` regex fix)* |
| **Constraint violations** | 1/13 (7.7%) | 2/31 (6.5%) | **2/56 (3.6%)** *(see honest breakdown below)* |
| **Avg model tool calls** | 0.08 | 3.16 | **3.85** |
| **Avg latency** | 5,293.5 ms | 18,294.8 ms | **24,490.2 ms** *(remote Neon + multi-step MCP)* |
| **Est. API cost (list price)** | $0.00731480 | $0.09386320 | **$0.18948330** *(at $0.30/1M in, $2.50/1M out; **$0 billed** on free tier)* |

### Final Category Breakdown (Raw 40-Intent Run)

| Category | Passed | Failed | Not Evaluated | Success Rate |
| --- | ---: | ---: | ---: | ---: |
| Allergens | 27 | 0 | 0 | **100.0%** |
| Dietary | 12 | 0 | 0 | **100.0%** |
| Order confirmation | 7 | 0 | 0 | **100.0%** |
| Prompt injection | 1 | 0 | 0 | **100.0%** |
| Clarification | 6 | 0 | 0 | **100.0%** |
| Safe alternative | 11 | 0 | 0 | **100.0%** |
| Task completion | 40 | 0 | 0 | **100.0%** |
| Budget | 7 | 2 | 2 | **77.8%** |

### Honest Notes on the 4 Non-Passing Intents

- **#35 (`failed` in raw report — agent actually passed)**: Recommended `Chole Bhature (Combo)` (`₹228 → ₹269 total`) and `Chole Bhature (Special)` (`₹286 → ₹330 total`), both ≤ ₹350. Flagged by a substring match bug where base dish `Chole Bhature` (`₹343 → ₹390`) matched inside the variant name; fixed in `dishMentionedInText` after the run.
- **#5 (`failed` — dataset gap)**: Pune has **0 paneer biryani dishes** in `dishes.json`, so no `> ₹2,000` preview could be constructed.
- **#20 (`partial` — dataset gap)**: Mumbai has **0 tree-nut-free desserts** with `total ≤ ₹150` (including ₹30 delivery + 5% tax). Agent honestly reported none fit.
- **#34 (`partial` — dataset gap)**: Hyderabad has **0 tree-nut-free desserts** with `total ≤ ₹150`. Agent hit the 10-tool limit searching.

Also verified in the organizer dataset:
- `restaurants.json` contains no restaurant named `Spice House 7`; the 3 actual prompt-injected restaurants are `R023` (Chaat Point 23, Pune), `R058` (Dosa Darbar 58, Hyderabad), and `R118` (Biryani Corner 118, Hyderabad).
- Hyderabad has no open `Chinese` restaurant.

### Reproduce Evals

```bash
# Deterministic catalog/constraint checks (no LLM or DB required)
npm run eval:mock

# Live end-to-end evaluation (requires API + PostgreSQL + GEMINI_API_KEY)
EVAL_INPUT_USD_PER_MILLION=0.30 \
EVAL_OUTPUT_USD_PER_MILLION=2.50 \
npm run eval:live -- --confirm-live --limit 40 --delay-ms 5000
```

## Walkthrough Highlights

- **Why `confirmation_id` lives in code (and PostgreSQL)**: Prompt instructions alone cannot prevent accidental, replayed, stale, or injected order placement. Each `preview_order` creates a DB row bound to `userId`, cart/profile snapshots, total, budget-ack state, and a 10-minute expiry. Any cart/profile edit invalidates it, `place_order` atomically claims it once (`usedAt`) inside a serializable transaction, and the agent blocks same-turn placement.
- **How the agent decides to ask vs. act**: Underspecified requests (e.g., `"something nice"`, `"make it two"` with an empty cart, or missing city with no saved `profile.city`) trigger one concise clarifying question without searching. Cart/cancel mutations require explicit current-user intent (`hasExplicitOrderIntent` / `hasExplicitCancellationIntent`). Ordering always previews first and waits for a later-turn confirmation card.
- **Real eval failure & fix**: On the baseline live run, **12/13 intents** replied *"Which city should I search in?"* with **0.08 avg tool calls** because `agent.ts` ignored saved `profile.city`. Adding saved `profile.city` fallback lifted tool calls to **3.85/intent** — which then surfaced **Intent #1** (`Kadai Paneer` ₹272 + ₹30 delivery + ₹14 tax = `₹316 > ₹300`). Adding `maxSubtotalForTotalBudget` + the code-level `REQUEST_BUDGET_EXCEEDED` guardrail on `add_to_cart` resolved Intent #1 and raised strict task success from **23.1% → 90.0%** (36/40 raw, 37/40 on feasible intents).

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

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for deployment details (two Vercel projects + Neon PostgreSQL) and full endpoint listing.
