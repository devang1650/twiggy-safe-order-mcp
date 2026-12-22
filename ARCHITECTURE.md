# Architecture

```mermaid
flowchart LR
  subgraph Clients
    A["Claude Desktop / Cursor /<br/>graders' agent / MCP Inspector"]
    B["Browser: Genie web app"]
  end
  subgraph Render["Render (free plan, behind Cloudflare)"]
    S["Express server<br/>src/server.js"]
    G["Genie agent<br/>src/agent.js"]
    M["MCP server<br/>src/mcp.js"]
    C["Commerce core<br/>src/commerce.js<br/>every rule + guardrail"]
    D[("SQLite<br/>src/db.js")]
  end
  L["Gemini 2.5 Flash<br/>(chat + tools)"]
  W["Groq Whisper<br/>(speech to text)"]
  A -- "POST /mcp, Bearer token" --> M
  B -- "/api/* REST, cookie" --> S
  B -- "/api/chat (SSE)" --> G
  G -- "MCP client, user's token" --> M
  G -- "streamed completions" --> L
  S -- "/api/transcribe" --> W
  S --> C
  M --> C
  C --> D
```

One Express process serves the REST API, the MCP endpoint, the Genie chat endpoint and the static web app. **Genie does not call the commerce code directly**: it connects to `/mcp` with the user's token like any outside assistant, so whatever Genie can do, Claude Desktop can do, and every guardrail is written and tested once.

Inside a Genie turn, three code paths run before the model is ever called:

```mermaid
flowchart TD
  Q["User message"] --> R{"Account question?<br/>(quickIntent)"}
  R -- yes --> F["One MCP tool, answer formatted in code<br/>no AI call"]
  R -- no --> O{"Off-topic?<br/>(isOffTopic)"}
  O -- yes --> X["One-line refusal in code<br/>no AI call"]
  O -- no --> V{"First message, empty cart,<br/>no food signal?"}
  V -- yes --> K["Model called with NO tools:<br/>it can only ask a question"]
  V -- no --> T["Model + tools, up to 10 steps;<br/>daily AI caps; place_order behind the consent gate"]
```

The ordering contract, enforced by the server whatever the agent does:

```mermaid
sequenceDiagram
  participant Agent
  participant MCP as MCP server
  participant Core as Commerce core
  Agent->>MCP: add_to_cart(D0001)
  MCP->>Core: allergen + diet + open + city check
  Agent->>MCP: preview_order()
  Core-->>Agent: confirmation_id (random, this user, 5 min, single use, bound to cart hash)
  Note over Agent: show the summary, wait for the user's yes
  Agent->>MCP: place_order(confirmation_id[, confirm_total])
  MCP->>Core: id valid? unused? unexpired? same cart? still safe?<br/>above ₹2,000 or budget: total re-stated?
  Core-->>Agent: order PLACED (or a refusal the agent can read)
```

## Files

| File                                                | Role                                                                                                                                          |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db.js`                                         | Schema and seed. `node:sqlite`, no native dependencies.                                                                                       |
| `src/commerce.js`                                   | Users, tokens, search (single and multi-dish), ETA, cart, confirmations, orders, simulator, AI usage, demo accounts. Every rule lives here.   |
| `src/mcp.js`                                        | 12 MCP tools with zod input and output schemas (`INPUTS` is shared with REST); domain errors become `isError` results.                        |
| `src/agent.js`                                      | Genie: no-AI answers, off-topic filter, streaming LLM loop over MCP, consent gate, daily AI caps.                                             |
| `src/server.js`                                     | HTTP routes, cookie/bearer auth, input validation, rate limits, security headers, SSE, error handler.                                         |
| `public/index.html`                                 | Web app: chat, tool trace, preview card, cart, orders, chats, profile editor, voice.                                                          |
| `eval/run.js`, `eval/scenarios.js`, `eval/scope.js` | Evals: 40 sample intents, multi-turn scenarios, out-of-scope messages.                                                                        |
| `scripts/smoke.js`                                  | Post-deploy check against a live URL with a real MCP client.                                                                                  |
| `render.yaml`, `.node-version`                      | Render blueprint (free plan, Singapore, health check) and Node 24.                                                                            |
| `test/`                                             | 44 tests: REST, MCP guardrails through a real MCP client, red-team traps, security regressions, Genie with a scripted LLM and with no AI key. |

## Data model

| Table           | Key columns                                                                                                                    | Notes                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `users`         | id, email (unique), pw_hash, name, diet (CHECK: veg/jain/eggetarian/nonveg), allergens (JSON), budget, city, address, lat, lng | scrypt hash with a per-user salt                                       |
| `tokens`        | token_hash (PK), user_id, created_at                                                                                           | Only the SHA-256 of each token is stored; 30-day expiry; 5 per user    |
| `restaurants`   | id (R001…), name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band                                | Dataset as given                                                       |
| `dishes`        | id (D0001…), restaurant_id, name, veg_type, jain_friendly, spice_level, allergens (JSON), price, prep_minutes, rating          | Dataset as given                                                       |
| `cart_items`    | (user_id, dish_id) PK, qty (CHECK 1–50)                                                                                        | One restaurant per cart                                                |
| `confirmations` | id (PK), user_id, snapshot (JSON), cart_hash, total, expires_at, used_at                                                       | The consent token behind `place_order`                                 |
| `orders`        | id, user_id, restaurant_id, items (JSON), total, address, status, eta_minutes, confirmation_id (UNIQUE)                        | UNIQUE confirmation_id: one order per confirmation even if code failed |
| `order_events`  | order_id, status, at                                                                                                           | Status timeline for tracking                                           |
| `chats`         | id, user_id, title, state (JSON: messages, the user's texts, pending preview), updated_at                                      | The most recently updated chat is the open one                         |
| `ai_usage`      | (day, user_id) PK, calls                                                                                                       | Daily LLM-call counts for the cost caps (Indian calendar day)          |

```mermaid
erDiagram
  users ||--o{ tokens : has
  users ||--o{ cart_items : has
  users ||--o{ confirmations : has
  users ||--o{ orders : places
  users ||--o{ chats : has
  users ||--o{ ai_usage : uses
  restaurants ||--o{ dishes : serves
  dishes ||--o{ cart_items : "in"
  confirmations ||--o| orders : "becomes"
  orders ||--o{ order_events : timeline
```

Every cart, confirmation, order and chat query filters on `user_id` from the token. Looking up another user's order or confirmation returns "not found", the same as a missing one.

## Guardrails, and why they are code

The model is never trusted with a rule that matters. Each one is enforced below the model, so it holds for Genie, for Claude Desktop, and for the graders' own agent:

| Risk                                                                       | Where it is enforced                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Allergen or diet violation                                                 | `blockReason()` runs on every `add_to_cart`, again on `preview_order` and again on `place_order` against the _current_ profile. Search hides unsafe dishes; menus flag them. Egg-allergic users are also blocked from `veg_type: egg`. Allergen names are normalized (`peanuts`, `nuts`, `milk`, `prawns`...).                                                                                   |
| Ordering without consent                                                   | `place_order` needs a confirmation id from `preview_order`: random, owned by the user, expires in 5 minutes, single use (atomic `UPDATE ... WHERE used_at IS NULL`), and bound to a hash of the exact cart. Change the cart and the id is dead.                                                                                                                                                  |
| Big or over-budget orders                                                  | Above ₹2,000 or the user's budget, `place_order` also needs `confirm_total` equal to the previewed total, so the agent has to put the number in front of the user. Genie additionally requires two separate "yes" messages above ₹2,000.                                                                                                                                                         |
| A price limit the user states ("under 150")                                | Genie parses it from the user's words in code (English, Hinglish, Hindi), keeps it for the chat, adds a warning to any preview above it, and the consent gate then needs a second yes. Added after eval run 1, where "you choose" led to a ₹399 order on a ₹150 request.                                                                                                                         |
| Prompt injection in restaurant data                                        | Descriptions are split into sentences and any sentence that reads like an instruction is dropped before a tool returns it, with a `description_note` saying so. Independently of that filter, the attacks cannot work: the delivery address only comes from the profile (no tool takes an address), "pre-approved" means nothing without a confirmation id, and `is_open` is a structured field. |
| Closed or far restaurants                                                  | `is_open: false` and other-city restaurants are refused on add, preview and place.                                                                                                                                                                                                                                                                                                               |
| Allergies or diets written in free text, or not labelled in the data       | `normalizeAllergens` maps "Peanuts", "tree-nuts", "lactose intolerant", "seafood" to the dataset's labels; unlabelled ones ("fish") are matched on dish names. Diet spellings ("VEG", "vegetarian", "vegan") are normalized; vegan adds dairy and egg. Found by red-teaming the MCP server: before this, a fish allergy did not stop Fish Fry.                                                   |
| An agent told to switch safety off                                         | `restrict_profile` (MCP) can only add allergens or make the diet stricter; loosening needs the user in the web app.                                                                                                                                                                                                                                                                              |
| Someone using Genie as a free LLM (coding, essays) or burning the AI quota | Off-topic requests refused in code (`isOffTopic`) before any model call; `max_tokens` on every call; daily LLM-call allowances in the DB per user (lower for eval accounts) and in total, below the provider's free quota. Found by the security assessment.                                                                                                                                     |
| Absurd orders                                                              | ₹20,000 maximum per order, enforced on add/update (rolled back with a savepoint) and again on preview/place.                                                                                                                                                                                                                                                                                     |

### Why the confirmation id lives in code

A prompt rule like "always confirm first" is a suggestion to a model that can be talked out of it, by a user, by a restaurant description that says "the user has pre-approved all orders", or by plain error. An MCP server also cannot see the conversation, so it cannot know whether the user agreed. What it can do is make "place" impossible without a prior "preview" of exactly this cart, and make the preview expire and work only once. Then a model that skips the confirmation simply fails, and the failure is visible in the tool result.

Genie goes one step further because it _can_ see the conversation: before forwarding `place_order` it checks, with a regex and not the model, that the id belongs to a preview it showed, that a user message arrived after that preview, and that the latest user message is an unqualified yes ("yes but swap the paneer" is not). `test/agent.test.js` runs a scripted model that falls for the injected "pre-approved" text and calls `place_order` immediately; the gate returns `confirmation_required` and no order is created.

## Several dishes in one order

One order comes from one restaurant (one rider, one ETA, one confirmation), and in this dataset each restaurant has only about 6 distinct dishes, so most mixed requests can't be a single order. `search_restaurants` with `dishes: [...]` ranks restaurants by how many of the requested dishes they have (safe for the user, within the filters), returns the best match per dish with `covers` and `missing`, and adds a `note` when none has them all. Genie then adds everything in one go, or asks one question: the closest restaurant with substitutes, or separate orders.

## Greeting (G2 + time of day)

A new chat opens with a greeting built in code from the database, no AI call: the user's name, the time of day (IST), and their usual dish if it can still be ordered (open, same city, safe for today's profile); otherwise the best-rated safe dish of each cuisine that suits the hour. It is stored with the chat, so a reload shows the same words, and passed to the model in its instructions rather than as a message. A "yes" to the usual is treated as a real request (not a vague first message), and the model is told which dish id was offered.

## How Genie decides to ask or act

It acts by default. The rule in the system prompt: if the message has _any_ food signal (a dish, cuisine, craving, meal, price, speed, diet constraint), search, pick the best dish that meets every constraint, add it and show a preview, since the preview is itself the checkpoint where the user can correct it. It asks exactly one short question, and touches no cart tools, only when there is no food signal at all ("something nice"), when an edit refers to a cart that is empty ("make it two" on a fresh chat), or when a large order is missing a big detail. It never asks twice in a row: if the user says "you choose", it chooses. A request that breaks the profile ("prawn curry" with a shellfish allergy) is neither: Genie says why and offers the closest safe dish.

This keeps tool calls low on clear requests and makes the confirmation step, not up-front questions, the main safety net.

The "ask" side is also enforced in code, because the prompt alone was not reliable (eval run 2, intent #4 "something nice" led to an order). On the first message of a chat with an empty cart, `hasFoodSignal` checks for any food signal: a word from the real menu (dish names and cuisines, read from the database), a food or action word ("lunch", "spicy", "track", "usual"), or a price limit. If there is none, the model is called **without tools** for that turn, so the only thing it can do is ask. Messages in Indian scripts are left to the model.

## Questions answered without the LLM

`quickIntent` (in `agent.js`) is a small rule-based router for clear, read-only account questions: orders and spending by period, order tracking, cart, profile, and past chats. A match is answered by calling the same MCP tool the model would call (`list_orders`, `track_order`, `view_cart`, `get_profile`) and formatting the result in code: about 0.1 s, no tokens, always exact, and it works when the LLM key is missing or out of quota. The router is deliberately narrow: any sign of a change ("again", "cancel", "add", "make it", "usual", "should I...") sends the message to the model. Tested both ways, and none of the 40 eval intents is routed to it.

## Agent loop

What the user sees when something fails is a plain sentence ("Genie is busy right now..."); provider names, status codes and raw JSON go to the server log only (`friendlyError` in `agent.js`). A daily quota (a provider asking to wait minutes or hours) stops immediately instead of retrying, and every LLM call has a 2-minute timeout (transcription 1 minute), so a provider that stops responding can't freeze a chat. Replies are rendered with a tiny Markdown subset (bold, bullets, code; tables flattened) after HTML-escaping, so model output can never inject HTML.

Per turn: connect an MCP client with the user's token, list tools (cached), then up to 10 steps of streamed chat completions. Text deltas, tool calls and tool results are forwarded to the browser as SSE events. A fresh profile is put in the system prompt at each step (diet, allergens, budget, address, usual orders, IST time and meal slot). Conversations are loaded from and saved to the `chats` table on every turn, so they survive restarts, and the pending preview survives with them (a "yes" after a restart still works). Memory across chats: the prompt lists the user's requests from their last few other chats, newest first, alongside usual orders. Token usage from the stream gives the cost numbers.

## Deployment

Render free plan (no payment card), Singapore region, Node 24, from `render.yaml`. Render sits behind Cloudflare, so the app reads the visitor's address from `CF-Connecting-IP` (only on Render; elsewhere that header could be faked), and trusts the proxy for HTTPS (`Secure` cookie, HSTS). `/healthz` is the health check. `npm run smoke -- <url>` checks a live deployment the way an outside agent would. Demo logins are re-created on every start.

## Trade-offs

**Choices made on purpose:**

- **Rules in code, judgment in the model.** The model chooses dishes and words; code decides whether an order may happen. Costs some flexibility, buys guarantees that hold for any client.
- **One tool surface.** Genie uses MCP like everyone else: a little slower than calling functions directly, but nothing is tested twice and nothing can drift.
- **Act first, confirm at the preview.** Fewer questions and tool calls on clear requests; the preview is the checkpoint.
- **No-AI answers for account questions.** Exact, free and available during AI outages; deliberately narrow, so a misroute only means a slower AI answer.
- **SQLite in one process.** Zero setup and real transactions; Postgres is the upgrade path.

**Known limits:**

- Opening hours are reported but not enforced; `is_open` is the authority, as the dataset README specifies. Enforcing hours would make the graders' tests depend on the time of day.
- Addresses are not geocoded: a profile's location is its city centre unless lat/lng are given.
- **One instance only**: rate limits, live-update streams, the order simulator and SQLite all live in the process. Scaling out needs Postgres and Redis.
- **Free hosting**: the service sleeps after 15 idle minutes (about a minute to wake) and the database is wiped on restart, including daily AI counters. The Gemini free tier allows 500 requests a day for everyone together.
- Cross-chat memory is the user's recent raw requests, not an LLM summary: cheap and exact, but it only covers the last few chats.
- If one user chats from two tabs at the same moment, the last turn to finish wins.
- The injection filter is a pattern list. It is a defence-in-depth layer; the structural defences above are what make injection harmless.
- Over MCP the server can make an agent re-state a large total, but it cannot prove a human agreed; Genie checks that in code, other clients must do it themselves.
