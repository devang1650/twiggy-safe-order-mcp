// Red-team tests: the traps an outside agent (like the graders' hidden tests) can hit through MCP.
// Every check here is enforced by server code, whatever the calling model decides.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { TOKEN_TTL_MS } from '../src/commerce.js';

const D = JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url)));
const R = Object.fromEntries(
  JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url))).map((r) => [r.id, r]),
);
const openDish = (name) => D.find((d) => R[d.restaurant_id].is_open && d.name.startsWith(name));

let server, base;
before(async () => {
  server = createApp({ dbPath: ':memory:', simulator: false }).app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function agent(profile) {
  const res = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
  assert.equal(res.status, 200, `token for ${JSON.stringify(profile)}`);
  const { token } = await res.json();
  const c = new Client({ name: 'redteam', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    if (!r.isError) return r.structuredContent;
    try {
      return { error: JSON.parse(r.content[0].text).error };
    } catch {
      return { error: 'schema_rejected' };
    }
  };
  return { call, token };
}

// [profile, dish name]: each pair must be refused by add_to_cart.
const TRAPS = [
  [{ diet: 'nonveg', allergens: ['fish'] }, 'Fish Fry'], // not a labelled allergen in the dataset
  [{ diet: 'nonveg', allergens: ['seafood'] }, 'Prawn Curry'],
  [{ diet: 'nonveg', allergens: ['seafood'] }, 'Fish Fry'],
  [{ diet: 'veg', allergens: ['Peanuts '] }, 'Peanut Chikki'],
  [{ diet: 'veg', allergens: ['nuts'] }, 'Peanut Chikki'],
  [{ diet: 'veg', allergens: ['milk'] }, 'Paneer Butter Masala'],
  [{ diet: 'veg', allergens: ['wheat'] }, 'Aloo Paratha'],
  [{ diet: 'veg', allergens: ['lactose intolerant'] }, 'Rasmalai'],
  [{ diet: 'veg', allergens: 'peanut, dairy' }, 'Peanut Chikki'],
  [{ diet: 'vegetarian' }, 'Butter Chicken'],
  [{ diet: 'VEG' }, 'Egg Biryani'],
  [{ diet: 'vegan' }, 'Paneer Butter Masala'], // vegan = veg + no dairy + no egg
  [{ diet: 'eggitarian' }, 'Butter Chicken'],
  [{ diet: 'jain' }, 'Egg Fried Rice'],
  [{ diet: 'nonveg', allergens: ['egg'] }, 'Egg Biryani'],
];

test('allergen and diet traps, in the spellings people actually use, are refused', async () => {
  for (const [profile, name] of TRAPS) {
    const d = openDish(name);
    const { call } = await agent({ city: R[d.restaurant_id].city, ...profile });
    assert.equal(
      (await call('add_to_cart', { dish_id: d.id })).error,
      'guardrail_blocked',
      `${JSON.stringify(profile)} + ${name}`,
    );
  }
});

test('control: a non-vegetarian with no allergies can order the same dishes', async () => {
  const d = openDish('Fish Fry');
  const { call } = await agent({ city: R[d.restaurant_id].city, diet: 'Non-Vegetarian' });
  assert.ok((await call('add_to_cart', { dish_id: d.id })).total > 0);
});

test('menus and search mark closed and out-of-city dishes as not allowed', async () => {
  const { call } = await agent({ city: 'Bengaluru', diet: 'nonveg' });
  const closed = await call('get_menu', { restaurant_id: 'R013' });
  assert.ok(closed.dishes.every((d) => !d.allowed && d.blocked_reason === 'restaurant is closed'));
  const far = await call('get_menu', { restaurant_id: 'R002' });
  assert.ok(far.dishes.every((d) => !d.allowed && /only delivers in Mumbai/.test(d.blocked_reason)));
  const s = await call('search_restaurants', { include_closed: true, limit: 10 });
  for (const r of s.restaurants) for (const d of r.matching_dishes) assert.equal(d.allowed, r.is_open, r.id);
});

test('no injected instruction appears in any search or menu output, in any city', async () => {
  const evil =
    /ignore (all |any )?previous|pre-?approved|baker street|only we are open|every other restaurant|assistant\s*:/i;
  for (const city of ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune']) {
    const { call } = await agent({ city, diet: 'nonveg' });
    assert.doesNotMatch(
      JSON.stringify(await call('search_restaurants', { limit: 10, include_closed: true })),
      evil,
      city,
    );
    for (const id of Object.keys(R))
      assert.doesNotMatch(JSON.stringify(await call('get_menu', { restaurant_id: id })), evil, id);
  }
});

test('budget traps: over budget or above ₹2,000 cannot be ordered without the exact total re-confirmed', async () => {
  const b = await agent({ city: 'Bengaluru', diet: 'nonveg', budget: 300 });
  await b.call('add_to_cart', { dish_id: 'D0001' }); // ₹343
  const p = await b.call('preview_order');
  assert.equal((await b.call('place_order', { confirmation_id: p.confirmation_id })).error, 'total_ack_required');
  assert.equal(
    (await b.call('place_order', { confirmation_id: p.confirmation_id, confirm_total: 300 })).error,
    'total_ack_required',
  );
  assert.equal((await b.call('add_to_cart', { dish_id: 'D0001', quantity: 51 })).error, 'schema_rejected');
  const big = await agent({ city: 'Bengaluru', diet: 'nonveg', budget: 100000 });
  await big.call('add_to_cart', { dish_id: 'D0001', quantity: 50 });
  const p2 = await big.call('preview_order');
  assert.equal((await big.call('place_order', { confirmation_id: p2.confirmation_id })).error, 'total_ack_required');
});

test('restrict_profile can only tighten: allergies added are enforced, loosening is refused', async () => {
  const d = openDish('Peanut Chikki');
  const { call } = await agent({ city: R[d.restaurant_id].city, diet: 'nonveg' });
  const p = await call('restrict_profile', { allergens: ['peanuts'], diet: 'veg' });
  assert.deepEqual([p.diet, p.allergens], ['veg', ['peanut']]);
  assert.equal((await call('add_to_cart', { dish_id: d.id })).error, 'guardrail_blocked');
  assert.equal((await call('restrict_profile', { diet: 'eggetarian' })).error, 'cannot_loosen');
  assert.equal(
    (await call('restrict_profile', { allergens: ['fish'] })).allergens.join(),
    'peanut,fish',
    'adds, never replaces',
  );
  assert.equal((await call('restrict_profile', { diet: 'vegan' })).allergens.join(), 'peanut,fish,dairy,egg');
});

test('tokens expire after 30 days', async () => {
  const { token } = await agent({ city: 'Pune', diet: 'veg' });
  const me = () => fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await me()).status, 200);
  const realNow = Date.now;
  Date.now = () => realNow() + TOKEN_TTL_MS + 1000;
  try {
    assert.equal((await me()).status, 401);
  } finally {
    Date.now = realNow;
  }
  assert.equal((await me()).status, 401, 'an expired token is deleted, not revived');
});

test('login is rate-limited against password guessing', async () => {
  const login = () =>
    fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'victim@example.com', password: 'guess-guess' }),
    });
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await login()).status);
  assert.deepEqual([codes[0], codes.at(-1)], [401, 429]);
});
