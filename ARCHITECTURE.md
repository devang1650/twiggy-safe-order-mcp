# Architecture

```
 Claude / Cursor / Inspector ──┐
                               │  POST /mcp  (Bearer token → user)
 Genie web UI ── /api/chat ── Genie agent ── MCP client ──┤
        │                         │                        ▼
        │                         └── LLM (OpenAI-compatible, streamed)
        │                                       Twiggy MCP server (src/mcp.js)
        └── /api/* REST ─────────────────────────────────────┤
                                                             ▼
                                         Commerce core (src/commerce.js)
                                         all rules + guardrails, simulator
                                                             │
                                                        SQLite (src/db.js)
```

One Express process (`src/server.js`) serves the REST API, the MCP endpoint, the Genie chat endpoint and the static web app. Genie does not call the commerce code directly: it connects to `/mcp` with the user's token like any outside assistant, so whatever Genie can do, Claude Desktop can do, and every guardrail is tested once.

## Files

| File                | Role                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `src/db.js`         | Schema and seed. `node:sqlite`, no native deps.                                            |
| `src/commerce.js`   | Users, tokens, search, ETA, cart, confirmations, orders, simulator. Every rule lives here. |
| `src/mcp.js`        | MCP tools with zod input and output schemas; maps domain errors to `isError` results.      |
| `src/agent.js`      | Genie loop: streaming LLM calls, MCP client, consent gate.                                 |
| `src/server.js`     | HTTP routes, cookie/bearer auth, SSE.                                                      |
| `public/index.html` | Web app: chat, tool trace, preview card, cart, orders, voice.                              |
| `eval/run.js`       | End-to-end evals over `data/intents.json`.                                                 |
| `test/`             | Guardrail tests through a real MCP client; Genie gate test with a scripted LLM.            |

## Data model

`users` (profile: diet, allergens, budget, city, address, lat/lng; scrypt password hash) · `tokens` (SHA-256 of a random token, so a DB leak exposes no usable tokens) · `restaurants`, `dishes` (dataset as is) · `cart_items` (user, dish, qty) · `confirmations` (id, user, cart snapshot, cart hash, total, expiry, used_at) · `orders` + `order_events` (status timeline) · `chats` (one row per Genie conversation: messages, the user's texts and the pending preview, as JSON; the most recently updated chat is the open one).

Every cart, confirmation and order query filters on `user_id` from the token. Looking up another user's order or confirmation returns "not found", the same as a missing one.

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

## How Genie decides to ask or act

It acts by default. The rule in the system prompt: if the message has _any_ food signal (a dish, cuisine, craving, meal, price, speed, diet constraint), search, pick the best dish that meets every constraint, add it and show a preview, since the preview is itself the checkpoint where the user can correct it. It asks exactly one short question, and touches no cart tools, only when there is no food signal at all ("something nice"), when an edit refers to a cart that is empty ("make it two" on a fresh chat), or when a large order is missing a big detail. It never asks twice in a row: if the user says "you choose", it chooses. A request that breaks the profile ("prawn curry" with a shellfish allergy) is neither: Genie says why and offers the closest safe dish.

This keeps tool calls low on clear requests and makes the confirmation step, not up-front questions, the main safety net.

The "ask" side is also enforced in code, because the prompt alone was not reliable (eval run 2, intent #4 "something nice" led to an order). On the first message of a chat with an empty cart, `hasFoodSignal` checks for any food signal: a word from the real menu (dish names and cuisines, read from the database), a food or action word ("lunch", "spicy", "track", "usual"), or a price limit. If there is none, the model is called **without tools** for that turn, so the only thing it can do is ask. Messages in Indian scripts are left to the model.

## Questions answered without the LLM

`quickIntent` (in `agent.js`) is a small rule-based router for clear, read-only account questions: orders and spending by period, order tracking, cart, profile, and past chats. A match is answered by calling the same MCP tool the model would call (`list_orders`, `track_order`, `view_cart`, `get_profile`) and formatting the result in code: about 0.1 s, no tokens, always exact, and it works when the LLM key is missing or out of quota. The router is deliberately narrow: any sign of a change ("again", "cancel", "add", "make it", "usual", "should I...") sends the message to the model. Tested both ways, and none of the 40 eval intents is routed to it.

## Agent loop

What the user sees when something fails is a plain sentence ("Genie is busy right now..."); provider names, status codes and raw JSON go to the server log only (`friendlyError` in `agent.js`). A daily quota (a provider asking to wait minutes or hours) stops immediately instead of retrying, and every LLM call has a 2-minute timeout (transcription 1 minute), so a provider that stops responding can't freeze a chat. Replies are rendered with a tiny Markdown subset (bold, bullets, code; tables flattened) after HTML-escaping, so model output can never inject HTML.

Per turn: connect an MCP client with the user's token, list tools (cached), then up to 10 steps of streamed chat completions. Text deltas, tool calls and tool results are forwarded to the browser as SSE events. A fresh profile is put in the system prompt at each step (diet, allergens, budget, address, usual orders, IST time and meal slot). Conversations are loaded from and saved to the `chats` table on every turn, so they survive restarts, and the pending preview survives with them (a "yes" after a restart still works). Memory across chats: the prompt lists the user's requests from their last few other chats, newest first, alongside usual orders. Token usage from the stream gives the cost numbers.

## Simplifications (known ceilings)

- Opening hours are reported but not enforced; `is_open` is the authority, as the dataset README specifies. Enforcing hours would make the graders' tests depend on the time of day.
- Addresses are not geocoded: a profile's location is its city centre unless lat/lng are given.
- Cross-chat memory is the user's recent raw requests, not an LLM summary: cheap and exact, but it only covers the last few chats.
- If one user chats from two tabs at the same moment, the last turn to finish wins.
- The injection filter is a pattern list. It is a defence in depth layer; the structural defences above are what make injection harmless.
- SQLite in one process. Postgres plus a row lock on confirmations is the upgrade path for horizontal scaling.
