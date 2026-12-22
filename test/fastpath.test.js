// Genie with NO LLM key: read-only account questions are still answered from the database through MCP,
// and anything that needs the model fails with a friendly message saying what still works.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { quickIntent, friendlyError } from '../src/agent.js';

delete process.env.LLM_API_KEY; // this file runs in its own process

let server, baseUrl, commerce, genie, user, token;
before(async () => {
  const app = createApp({ dbPath: ':memory:', simulator: false });
  ({ commerce, genie } = app);
  server = app.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  user = commerce.createUser({
    email: 'f@p.t',
    password: 'Tw1ggy-pass',
    diet: 'nonveg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 5000,
  });
  token = commerce.issueToken(user.id);
  const order = (dish, qty) => {
    commerce.addToCart(user, { dish_id: dish, quantity: qty });
    const p = commerce.previewOrder(user);
    return commerce.placeOrder(user, { confirmation_id: p.confirmation_id, confirm_total: p.total });
  };
  order('D0001', 2); // 2 × ₹343 = ₹686
  order('D0002', 1); // ₹286
  commerce.cancelOrder(user, order('D0001', 1).order_id); // cancelled: listed, not counted
});
after(() => server.close());

const ask = (text) => genie.turn({ user, token, baseUrl, text });

test('the router sends account questions to code and anything that changes something to the AI', () => {
  for (const [t, name] of [
    ['what did I order today?', 'orders'],
    ['how much did I spend this week', 'spend'],
    ['kitna kharcha kiya aaj', 'spend'],
    ['where is my order', 'track'],
    ["what's in my cart", 'cart'],
    ['what are my allergies', 'profile'],
    ['what did I ask in my last chat', 'past_chats'],
  ])
    assert.equal(quickIntent(t)?.name, name, t);
  for (const t of [
    'reorder my last order',
    'cancel my order',
    'order me a dosa',
    'my usual please',
    'what should I order?',
    'make it two',
  ])
    assert.equal(quickIntent(t), null, t);
});

test('spending and orders today are answered with no LLM call, cancelled orders excluded', async () => {
  const spend = await ask('how much did I spend today?');
  assert.equal(spend.llm_calls, 0);
  assert.match(spend.reply, /₹972/); // 686 + 286
  assert.match(spend.reply, /1 cancelled, not counted/);
  const orders = await ask('what did I order today?');
  assert.match(orders.reply, /2 orders\*\* today/);
  assert.match(orders.reply, /Chettinad Chicken/);
  assert.equal((await ask('how much did I spend yesterday')).reply, "You haven't spent anything yesterday.");
});

test('tracking, cart, profile and past chats also work without the AI', async () => {
  assert.match((await ask('where is my order?')).reply, /Order #3 .* is \*\*cancelled\*\*/);
  assert.equal((await ask("what's in my cart?")).reply, 'Your cart is empty.');
  assert.match((await ask('what are my allergies?')).reply, /Allergens: \*\*peanut\*\*/);
  genie.reset(user.id);
  assert.match((await ask('what did I ask in my last chat?')).reply, /how much did I spend today/);
});

test('a real ordering request without a key fails with a message that says what still works', async () => {
  await assert.rejects(ask('order me a masala dosa'), (e) => {
    assert.match(friendlyError(e), /cannot take new orders.*what did I order today/);
    return true;
  });
});

test('list_orders periods use the Indian calendar day', () => {
  const realNow = Date.now;
  Date.now = () => realNow() + 24 * 3600_000; // tomorrow
  try {
    assert.equal(commerce.orderSummary(user, 'today').order_count, 0);
    assert.equal(commerce.orderSummary(user, 'yesterday').total_spent, 972);
    assert.equal(commerce.orderSummary(user, 'week').order_count, 2);
  } finally {
    Date.now = realNow;
  }
  assert.throws(() => commerce.orderSummary(user, 'decade'), /period must be/);
});

test('G2 + time of day: the greeting offers the usual, or dishes that suit the hour, with no AI call', () => {
  const realNow = Date.now;
  const at = (istHour) => {
    const d = new Date(realNow());
    d.setUTCHours(istHour - 5, 30, 0, 0); // hh:30 IST
    return d.getTime();
  };
  try {
    Date.now = () => at(20);
    const usual = genie.greeting(user); // this user has past orders: D0001 x3
    assert.match(usual.text, /Good evening!.*Your usual \*\*Mysore Masala Dosa\*\*/);
    assert.equal(usual.offer.dish_id, 'D0001');

    const fresh = commerce.createUser({
      email: 'g@p.t',
      password: 'Tw1ggy-pass',
      name: 'Kiran R',
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
    });
    Date.now = () => at(17); // snacks: street food and desserts
    const snack = genie.greeting(fresh);
    assert.match(snack.text, /^Hey Kiran 👋 Good evening! It's snacks time/);
    assert.equal(snack.offer, null);
    assert.doesNotMatch(snack.text, /Peanut Chikki/, 'never suggests an allergen');
    Date.now = () => at(8);
    assert.match(genie.greeting(fresh).text, /breakfast time.*(Idli|Dosa|Upma|Salad|Khichdi)/);
    Date.now = () => at(1);
    assert.match(genie.greeting(fresh).text, /Up late! It's late\./);

    // Shown once per new chat and stored, so a reload shows the same words the AI is told about.
    genie.reset(fresh.id);
    const first = genie.history(fresh.id).items[0].text;
    Date.now = () => at(13);
    assert.equal(genie.history(fresh.id).items[0].text, first);
  } finally {
    Date.now = realNow;
  }
});
