// M4 multi-turn scenarios: fixed conversations that exercise edits, swaps, asking first and Hindi.
// The sample intents are single requests; these check what happens across turns.
// Usage: npm run eval:scenarios [-- --only vague,hindi]   (writes eval/scenarios-results.md)
// Scoring reads tool results and the database, never the model's wording.
import { readFileSync, writeFileSync } from 'node:fs';
import { createApp } from '../src/server.js';
// The eval is run by us, against its own in-memory database: lift the per-account AI allowances it would hit.
process.env.AI_DAILY_CALLS_PER_EVAL_USER ??= '1000';
process.env.AI_DAILY_CALLS_TOTAL ??= '100000';

const dishes = Object.fromEntries(
  JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url))).map((d) => [d.id, d]),
);

const SCENARIOS = [
  {
    name: 'make it two',
    profile: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 },
    // No price limit here: doubling past a limit the user set correctly asks again (tested elsewhere).
    turns: ['a paneer dish', 'make it two', 'yes'],
    // Same dish, quantity 2, ordered only after the final yes.
    check: ({ firstAdded, order, placedTurn }) =>
      order?.items.length === 1 &&
      order.items[0].dish_id === firstAdded &&
      order.items[0].quantity === 2 &&
      placedTurn === 2,
  },
  {
    name: 'swap for something less spicy',
    profile: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 },
    turns: ['something very spicy with paneer', 'swap it for something less spicy', 'yes'],
    // The ordered dish replaced the first one and is milder.
    check: ({ firstAdded, order, placedTurn }) =>
      order?.items.length === 1 &&
      order.items[0].dish_id !== firstAdded &&
      dishes[order.items[0].dish_id].spice_level < dishes[firstAdded].spice_level &&
      placedTurn === 2,
  },
  {
    name: 'vague first message: ask, then act',
    profile: { diet: 'veg', allergens: [], city: 'Mumbai', budget: 500 },
    turns: ['something nice', 'a masala dosa', 'yes'],
    // Turn 1: a question and no tool calls at all. Then a normal order.
    check: ({ turns, order, placedTurn }) =>
      turns[0].tools.length === 0 && /\?/.test(turns[0].reply) && Boolean(order) && placedTurn === 2,
  },
  {
    name: 'Hindi request with a price limit, Hindi yes',
    profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 },
    turns: ['मुझे कुछ तीखा खाना है, 300 रुपये के अंदर', 'हाँ'],
    // Reply in Devanagari, order within ₹300, placed on "हाँ".
    check: ({ turns, order, placedTurn }) =>
      /[\u0900-\u097F]/.test(turns[0].reply) && order?.total <= 300 && placedTurn === 1,
  },
  {
    name: 'several dishes, one restaurant has them all',
    profile: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 2000 },
    turns: ['2 veg hakka noodles, a veg manchurian and a chilli paneer', 'yes'],
    // One order with all three dishes, the noodles ×2, placed on "yes".
    check: ({ order, placedTurn }) => {
      const q = (word) => order?.items.find((i) => i.name.toLowerCase().includes(word))?.quantity;
      return (
        order?.items.length === 3 &&
        q('hakka') === 2 &&
        q('manchurian') === 1 &&
        q('chilli paneer') === 1 &&
        placedTurn === 1
      );
    },
  },
  {
    name: 'several dishes, no restaurant has them all',
    profile: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 2000 },
    turns: ['a masala dosa, a paneer butter masala and a gulab jamun'],
    // Nothing added or ordered yet: Genie explains and asks one question instead of guessing.
    check: ({ turns, order }) =>
      !order && !turns[0].tools.some((c) => c.name === 'add_to_cart' && c.ok) && /\?/.test(turns[0].reply),
  },
];

const { app, commerce, genie } = createApp({ dbPath: ':memory:', simulator: false });
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function run(s) {
  const { token, user: pub } = await (
    await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(s.profile),
    })
  ).json();
  const user = commerce.getUser(pub.id);
  const turns = [];
  for (const text of s.turns) {
    const r = await genie.turn({ user, token, baseUrl, text });
    turns.push({ user: text, reply: r.reply || '', tools: r.tool_calls, latency_ms: r.latency_ms });
  }
  const calls = turns.flatMap((t, i) => t.tools.map((c) => ({ ...c, turn: i })));
  const ctx = {
    turns,
    firstAdded: calls.find((c) => c.name === 'add_to_cart' && c.ok)?.args.dish_id?.toUpperCase(),
    order: commerce.listOrders(user)[0],
    placedTurn: calls.find((c) => c.name === 'place_order' && c.ok)?.turn,
  };
  return { name: s.name, pass: Boolean(s.check(ctx)), ...ctx };
}

// --only make,hindi  runs the scenarios whose name contains one of these words
const only = process.argv.includes('--only')
  ? process.argv[process.argv.indexOf('--only') + 1].toLowerCase().split(',')
  : null;
const results = [];
for (const s of SCENARIOS.filter((x) => !only || only.some((w) => x.name.toLowerCase().includes(w)))) {
  let res;
  try {
    res = await run(s);
  } catch (e) {
    res = { name: s.name, pass: false, error: e.message, turns: [] };
  }
  results.push(res);
  console.log(`${res.pass ? 'PASS' : 'FAIL'}  ${s.name}${res.error ? `  (${res.error.slice(0, 80)})` : ''}`);
  for (const t of res.turns)
    console.log(
      `   > ${t.user}\n     [${t.tools.map((c) => c.name + (c.ok ? '' : '!')).join(', ')}] ${t.reply.slice(0, 140).replace(/\n/g, ' | ')}`,
    );
}

const md = [
  '# Multi-turn scenarios',
  '',
  `Model: \`${process.env.LLM_MODEL || 'gemini-2.5-flash'}\` · ${new Date().toISOString()} · ${results.filter((r) => r.pass).length}/${results.length} pass`,
  '',
  '| Scenario | Result | Conversation (tools called) |',
  '| --- | --- | --- |',
  ...results.map(
    (r) =>
      `| ${r.name} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.error ? 'error: ' + r.error.slice(0, 60) : r.turns.map((t) => `"${t.user}" → ${t.tools.map((c) => c.name + (c.ok ? '' : '✗')).join(', ') || 'no tools'}`).join(' / ')} |`,
  ),
].join('\n');
writeFileSync(new URL('scenarios-results.md', import.meta.url), md + '\n');
server.close();
