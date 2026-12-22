// REST API: auth, per-user isolation, search filters and the ETA formula, input validation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { travelMinutes } from '../src/commerce.js';

let server, base;
before(async () => {
  server = createApp({ dbPath: ':memory:', simulator: false }).app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, { token, body } = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};

test('signup, login, wrong password, profile, logout', async () => {
  const profile = {
    email: 'Asha@Example.com',
    password: 'longenough7',
    diet: 'jain',
    allergens: ['Peanuts'],
    city: 'pune',
    budget: 400,
  };
  const s = await call('POST', '/api/auth/signup', { body: profile });
  assert.equal(s.status, 200);
  assert.deepEqual(
    [s.body.user.city, s.body.user.allergens],
    ['Pune', ['peanut']],
    'city and allergens are normalized',
  );
  assert.equal((await call('POST', '/api/auth/signup', { body: profile })).status, 409, 'duplicate email');
  assert.equal(
    (await call('POST', '/api/auth/signup', { body: { ...profile, email: 'x@y.z', password: 'short' } })).status,
    400,
  );
  assert.equal(
    (await call('POST', '/api/auth/login', { body: { email: 'asha@example.com', password: 'wrong-pass' } })).status,
    401,
  );
  assert.equal(
    (await call('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'longenough7' } })).status,
    401,
  );
  const { body: l } = await call('POST', '/api/auth/login', {
    body: { email: 'asha@example.com', password: 'longenough7' },
  });
  assert.equal((await call('GET', '/api/me', { token: l.token })).body.diet, 'jain');
  await call('POST', '/api/auth/logout', { token: l.token });
  assert.equal((await call('GET', '/api/me', { token: l.token })).status, 401, 'token revoked');
  assert.equal((await call('GET', '/api/cart')).status, 401, 'no token');
});

test('search filters and ETA = prep + travel', async () => {
  const { body } = await call('POST', '/api/eval/token', { body: { diet: 'nonveg', city: 'Bengaluru' } });
  const { body: s } = await call(
    'GET',
    '/api/restaurants?veg_only=true&max_price=300&max_eta_minutes=35&min_spice=3&limit=10',
    { token: body.token },
  );
  assert.ok(s.restaurants.length > 0);
  for (const r of s.restaurants) {
    assert.equal(r.city, 'Bengaluru');
    assert.ok(r.is_open);
    // distance_km is rounded to 0.1 km for display; travel uses the exact distance.
    assert.ok(Math.abs(r.travel_minutes - travelMinutes(r.distance_km)) <= 1, 'travel from distance');
    for (const d of r.matching_dishes) {
      assert.ok(d.veg_type === 'veg' && d.price <= 300 && d.spice_level >= 3 && d.eta_minutes <= 35, d.id);
      assert.equal(d.eta_minutes, d.prep_minutes + r.travel_minutes);
    }
  }
  assert.ok(
    !(await call('GET', '/api/restaurants?query=ice%20cream', { token: body.token })).body.restaurants.some((r) =>
      r.matching_dishes.some((d) => /rice/i.test(d.name)),
    ),
    '"ice" must not match "rice"',
  );
});

test('cart input is validated instead of crashing', async () => {
  const { body } = await call('POST', '/api/eval/token', { body: { diet: 'nonveg', city: 'Bengaluru' } });
  for (const quantity of ['abc', 0, 51, 1.5]) {
    assert.equal(
      (await call('POST', '/api/cart/items', { token: body.token, body: { dish_id: 'D0001', quantity } })).status,
      400,
      String(quantity),
    );
  }
  assert.equal(
    (await call('POST', '/api/cart/items', { token: body.token, body: { dish_id: 'D0001', quantity: 2 } })).body.total,
    686,
  );
  assert.equal((await call('PATCH', '/api/cart/items/D0001', { token: body.token, body: {} })).status, 400);
  assert.equal(
    (await call('PATCH', '/api/cart/items/D0001', { token: body.token, body: { quantity: 0 } })).body.items.length,
    0,
  );
});

test('profile edits are validated and take effect immediately', async () => {
  const { body } = await call('POST', '/api/eval/token', { body: { diet: 'nonveg', city: 'Bengaluru' } });
  const t = body.token;
  assert.equal(
    (await call('POST', '/api/cart/items', { token: t, body: { dish_id: 'D0002' } })).status,
    200,
    'nonveg allowed',
  );
  for (const bad of [{ diet: 'carnivore' }, { city: 'Paris' }, { budget: -5 }, { allergens: 42 }]) {
    assert.equal((await call('PATCH', '/api/me', { token: t, body: bad })).status, 400, JSON.stringify(bad));
  }
  const { body: p } = await call('PATCH', '/api/me', {
    token: t,
    body: { diet: 'veg', allergens: ['Peanuts'], budget: 350, address: 'Flat 2, MG Road', city: 'Mumbai' },
  });
  assert.deepEqual(
    [p.diet, p.allergens, p.budget, p.address, p.city],
    ['veg', ['peanut'], 350, 'Flat 2, MG Road', 'Mumbai'],
  );
  assert.equal(
    (await call('POST', '/api/orders/preview', { token: t })).status,
    422,
    'cart item is now unsafe / out of city',
  );
  assert.equal(
    (await call('POST', '/api/cart/items', { token: t, body: { dish_id: 'D0026' } })).body.error,
    'guardrail_blocked',
  );
});

test('multi-dish search ranks restaurants by dishes covered and never offers an unsafe one', async () => {
  const { body } = await call('POST', '/api/eval/token', {
    body: { diet: 'veg', allergens: ['dairy'], city: 'Bengaluru' },
  });
  const t = body.token;
  const search = async (dishes) =>
    (await call('GET', `/api/restaurants?dishes=${encodeURIComponent(dishes.join(','))}`, { token: t })).body;
  const all = await search(['veg hakka noodles', 'veg manchurian']);
  assert.equal(all.requested, 2);
  assert.equal(all.restaurants[0].covers, 2);
  assert.deepEqual(all.restaurants[0].missing, []);
  assert.deepEqual(
    all.restaurants[0].matching_dishes.map((d) => d.for),
    ['veg hakka noodles', 'veg manchurian'],
  );
  assert.equal(all.note, undefined);
  for (let i = 1; i < all.restaurants.length; i++)
    assert.ok(all.restaurants[i - 1].covers >= all.restaurants[i].covers);
  const mixed = await search(['masala dosa', 'paneer butter masala', 'gulab jamun']);
  assert.ok(mixed.restaurants[0].covers < 3 && mixed.restaurants[0].missing.length > 0);
  assert.match(mixed.note, /No restaurant .* has all 3 dishes/);
  assert.ok(mixed.dishes_hidden_for_diet_or_allergy > 0, 'paneer (dairy) was hidden');
  for (const r of mixed.restaurants) for (const d of r.matching_dishes) assert.ok(!d.allergens.includes('dairy'), d.id);
  assert.equal(
    (await call('GET', '/api/restaurants?dishes=only-one', { token: t })).status,
    400,
    'needs 2 to 6 dishes',
  );
});
