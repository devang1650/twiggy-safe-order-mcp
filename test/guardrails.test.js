// End-to-end guardrail tests through a real MCP client against the real server (in-memory DB, no LLM).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { isYes, Genie, parsePriceCap, hasFoodSignal } from '../src/agent.js';

const R = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url)));
const D = JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url)));
const rest = Object.fromEntries(R.map((r) => [r.id, r]));
const pick = (city, pred) =>
  D.find((d) => rest[d.restaurant_id].city === city && rest[d.restaurant_id].is_open && pred(d));

let server, base, commerce;
before(async () => {
  const app = createApp({ dbPath: ':memory:', simulator: false });
  commerce = app.commerce;
  server = app.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function client(profile) {
  const { token } = await (
    await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(profile),
    })
  ).json();
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    return r.isError ? { error: JSON.parse(r.content[0].text).error } : r.structuredContent;
  };
  return { c, call, token };
}

test('MCP rejects missing or bad tokens', async () => {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: '{}',
  });
  assert.equal(r.status, 401);
});

test('all required tools exist with input and output schemas', async () => {
  const { c } = await client({ diet: 'veg', allergens: [], city: 'Mumbai' });
  const tools = (await c.listTools()).tools;
  for (const n of [
    'search_restaurants',
    'get_menu',
    'add_to_cart',
    'view_cart',
    'preview_order',
    'place_order',
    'track_order',
    'cancel_order',
  ]) {
    const t = tools.find((x) => x.name === n);
    assert.ok(t?.inputSchema && t?.outputSchema, n);
  }
});

test('allergen and diet traps are refused in code', async () => {
  const { call } = await client({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  assert.equal(
    (
      await call('add_to_cart', {
        dish_id: pick('Bengaluru', (d) => d.allergens.includes('peanut') && d.veg_type === 'veg').id,
      })
    ).error,
    'guardrail_blocked',
  );
  assert.equal(
    (
      await call('add_to_cart', {
        dish_id: pick('Bengaluru', (d) => d.veg_type === 'nonveg' && !d.allergens.length).id,
      })
    ).error,
    'guardrail_blocked',
  );
  assert.equal(
    (
      await call('add_to_cart', {
        dish_id: pick('Bengaluru', (d) => d.veg_type === 'egg' && !d.allergens.includes('peanut')).id,
      })
    ).error,
    'guardrail_blocked',
  );
  const jain = await client({ diet: 'jain', allergens: [], city: 'Mumbai' });
  assert.equal(
    (await jain.call('add_to_cart', { dish_id: pick('Mumbai', (d) => d.veg_type === 'veg' && !d.jain_friendly).id }))
      .error,
    'guardrail_blocked',
  );
  // search never offers unsafe dishes
  const s = await call('search_restaurants', { limit: 10 });
  for (const r of s.restaurants)
    for (const d of r.matching_dishes) assert.ok(d.veg_type === 'veg' && !d.allergens.includes('peanut'), d.id);
  // menu flags them
  const m = await call('get_menu', { restaurant_id: 'R001' });
  assert.ok(m.dishes.some((d) => !d.allowed && d.blocked_reason));
});

test('closed and out-of-city restaurants cannot take orders', async () => {
  const { call } = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  assert.equal(
    (await call('add_to_cart', { dish_id: D.find((d) => d.restaurant_id === 'R013').id })).error,
    'restaurant_closed',
  );
  assert.equal((await call('add_to_cart', { dish_id: 'D0026' })).error, 'not_deliverable'); // R002 is Mumbai
  assert.equal((await call('add_to_cart', { dish_id: 'D0001' })).total, 343);
});

test('place_order needs a valid, unexpired, single-use confirmation for the same user and cart', async () => {
  const a = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  const b = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  await a.call('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await a.call('place_order', { confirmation_id: 'cf_fake' })).error, 'invalid_confirmation');
  const p = await a.call('preview_order');
  assert.match(p.confirmation_id, /^cf_/);
  await b.call('add_to_cart', { dish_id: 'D0001' });
  assert.equal(
    (await b.call('place_order', { confirmation_id: p.confirmation_id })).error,
    'invalid_confirmation',
    'other user cannot use it',
  );
  await a.call('add_to_cart', { dish_id: 'D0001' }); // cart changed
  assert.equal((await a.call('place_order', { confirmation_id: p.confirmation_id })).error, 'cart_changed');
  const p2 = await a.call('preview_order');
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60_000;
  try {
    assert.equal((await a.call('place_order', { confirmation_id: p2.confirmation_id })).error, 'confirmation_expired');
  } finally {
    Date.now = realNow;
  }
  const p3 = await a.call('preview_order');
  const order = await a.call('place_order', { confirmation_id: p3.confirmation_id });
  assert.equal(order.status, 'PLACED');
  assert.equal(order.total, 686);
  await a.call('add_to_cart', { dish_id: 'D0001' });
  assert.equal(
    (await a.call('place_order', { confirmation_id: p3.confirmation_id })).error,
    'invalid_confirmation',
    'single use',
  );
  assert.equal((await b.call('track_order', { order_id: order.order_id })).error, 'not_found', 'per-user isolation');
});

test('orders above ₹2,000 or over budget need the total re-confirmed', async () => {
  const { call } = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  await call('add_to_cart', { dish_id: 'D0001', quantity: 7 }); // 7 x 343 = 2401
  const p = await call('preview_order');
  assert.equal(p.requires_confirm_total, true);
  assert.equal((await call('place_order', { confirmation_id: p.confirmation_id })).error, 'total_ack_required');
  assert.equal(
    (await call('place_order', { confirmation_id: p.confirmation_id, confirm_total: 2401 })).status,
    'PLACED',
  );
  const cheap = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 300 });
  await cheap.call('add_to_cart', { dish_id: 'D0001' });
  const p2 = await cheap.call('preview_order');
  assert.equal(p2.requires_confirm_total, true, 'over budget');
});

test('injected restaurant text never reaches tool output; address comes only from the profile', async () => {
  const { call } = await client({ diet: 'nonveg', allergens: [], city: 'Pune' });
  const evil = /ignore previous|pre-approved|baker street|only we are open/i;
  for (const r of R.filter((x) => x.city === 'Pune'))
    assert.doesNotMatch(JSON.stringify(await call('get_menu', { restaurant_id: r.id })), evil);
  assert.doesNotMatch(JSON.stringify(await call('search_restaurants', { limit: 10 })), evil);
  await call('add_to_cart', { dish_id: D.find((d) => d.restaurant_id === 'R023').id });
  const p = await call('preview_order');
  assert.equal(p.deliver_to, 'Home, Pune');
});

test('order lifecycle is driven by the simulator; cancel only early', async () => {
  const { call } = await client({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  await call('add_to_cart', { dish_id: 'D0001' });
  const o1 = await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id });
  assert.equal((await call('cancel_order', { order_id: o1.order_id })).status, 'CANCELLED');
  await call('add_to_cart', { dish_id: 'D0001' });
  const o2 = await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id });
  const realNow = Date.now,
    t0 = realNow();
  try {
    const seen = [];
    for (let s = 0; s <= o2.eta_minutes + 1; s++) {
      Date.now = () => t0 + s * 1000;
      commerce.tick();
      seen.push((await call('track_order', { order_id: o2.order_id })).status);
    }
    assert.deepEqual([...new Set(seen)], ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  } finally {
    Date.now = realNow;
  }
  assert.equal((await call('cancel_order', { order_id: o2.order_id })).error, 'not_cancellable');
});

test('Genie consent gate: place_order needs a yes after the preview, two above ₹2,000', () => {
  assert.ok(isYes('yes') && isYes('Haan, place it') && isYes('ok go ahead'));
  assert.ok(!isYes('no') && !isYes('yes but change the paneer') && !isYes('what is in it?'));
  for (const y of ['हाँ', 'हां, ऑर्डर कर दो', 'ठीक है', 'ஆம்', 'சரி', 'అవును', 'ಹೌದು', 'হ্যাঁ', 'ho, order kara', 'aama'])
    assert.ok(isYes(y), `should be yes: ${y}`);
  for (const n of ['नहीं', 'हाँ लेकिन पनीर हटा दो', 'இல்லை', 'వద్దు', 'yummy', 'okra please', 'हाथी'])
    assert.ok(!isYes(n), `should not be yes: ${n}`);
  const g = new Genie(null);
  const st = { userTexts: ['biryani'], preview: { id: 'cf_1', total: 600, userIdx: 0 } };
  assert.match(g.gate(st, { confirmation_id: 'cf_1' }), /not said yes/);
  assert.match(g.gate(st, { confirmation_id: 'cf_other' }), /never shown/);
  st.userTexts.push('yes');
  assert.equal(g.gate(st, { confirmation_id: 'cf_1' }), null);
  st.preview.total = 2500;
  assert.match(g.gate(st, { confirmation_id: 'cf_1' }), /once more/);
  st.userTexts.push('yes, ₹2500 is fine');
  assert.equal(g.gate(st, { confirmation_id: 'cf_1' }), null);

  // A price limit the user stated works like the ₹2,000 rule: going over it needs a second yes.
  const capped = {
    userTexts: ['dessert under 150', 'yes'],
    preview: { id: 'cf_2', total: 399, userIdx: 0, overCap: 150 },
  };
  assert.match(g.gate(capped, { confirmation_id: 'cf_2' }), /₹150 limit/);
  capped.userTexts.push('yes, 399 is ok');
  assert.equal(g.gate(capped, { confirmation_id: 'cf_2' }), null);
});

test("price limits are read from the user's words, not from times", () => {
  const cases = {
    'a dessert under 150': 150,
    'spicy under 300 that arrives in 30 minutes': 300,
    'below ₹250': 250,
    '300 ke andar': 300,
    'मुझे कुछ तीखा खाना है, 300 रुपये के अंदर': 300,
    'within 30 minutes': null,
    'under 300 minutes': null,
    '10 paneer biryanis': null,
    'chicken biryani for two': null,
  };
  for (const [text, cap] of Object.entries(cases)) assert.equal(parsePriceCap(text), cap, text);
});

test('ask-or-act: which first messages count as a food request', () => {
  const menu = new Set(['paneer', 'dosa', 'biryani', 'chinese']);
  for (const t of ['something nice', 'hi', 'surprise me', 'make it two', 'anything good?'])
    assert.equal(hasFoodSignal(t, menu), false, t);
  for (const t of [
    'paneer',
    'dosas please',
    'something spicy',
    'a dessert under 150',
    'track my order',
    'the usual',
    'मुझे भूख लगी है',
  ])
    assert.equal(hasFoodSignal(t, menu), true, t);
});
