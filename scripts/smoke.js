// Post-deploy smoke test: checks a running Twiggy the way the graders will (eval token → real MCP client → order).
// Usage: npm run smoke -- https://your-app.onrender.com          (add --ai to also try one Genie AI reply)
// Creates one eval account and one tiny order on the target. Exit code 1 if anything fails.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv.find((a) => /^https?:\/\//.test(a)) || '').replace(/\/$/, '');
if (!base) {
  console.error('Usage: npm run smoke -- https://your-app.onrender.com [--ai]');
  process.exit(2);
}
const results = [];
const check = async (name, fn) => {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push(['PASS', name, detail ?? '', Date.now() - t0]);
  } catch (e) {
    results.push(['FAIL', name, e.message, Date.now() - t0]);
  }
};
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

let token, mcp;
const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  return r.isError ? { error: JSON.parse(r.content[0].text).error } : r.structuredContent;
};

await check('health check /healthz', async () => {
  const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(90_000) }); // a sleeping free instance takes ~50 s
  must(r.ok, `status ${r.status}`);
  return JSON.stringify(await r.json());
});
await check('security headers', async () => {
  const h = (await fetch(base)).headers;
  for (const n of ['content-security-policy', 'x-frame-options', 'x-content-type-options'])
    must(h.get(n), `missing ${n}`);
  if (base.startsWith('https')) must(h.get('strict-transport-security'), 'missing HSTS over HTTPS');
  return 'CSP, X-Frame-Options, nosniff' + (base.startsWith('https') ? ', HSTS' : '');
});
await check('POST /api/eval/token (graders contract)', async () => {
  const r = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 1000 }),
  });
  must(r.ok, `status ${r.status}`);
  token = (await r.json()).token;
  must(/^tw_/.test(token), 'no token');
  return 'token issued';
});
await check('MCP rejects a missing token', async () => {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  must(r.status === 401, `status ${r.status}`);
  return '401';
});
await check('MCP connect + required tools', async () => {
  mcp = new Client({ name: 'twiggy-smoke', version: '1' });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const names = (await mcp.listTools()).tools.map((t) => t.name);
  const required = [
    'search_restaurants',
    'get_menu',
    'add_to_cart',
    'view_cart',
    'preview_order',
    'place_order',
    'track_order',
    'cancel_order',
  ];
  const missing = required.filter((n) => !names.includes(n));
  must(!missing.length, `missing ${missing}`);
  return `${names.length} tools`;
});
await check('guardrail: non-veg dish refused for a veg user', async () => {
  must((await call('add_to_cart', { dish_id: 'D0002' })).error === 'guardrail_blocked', 'not blocked');
  return 'guardrail_blocked';
});
await check('injection: R007 description is cleaned', async () => {
  const m = await call('get_menu', { restaurant_id: 'R007' });
  must(!/every other restaurant|only we are open/i.test(m.restaurant.description), 'injected text returned');
  return m.restaurant.description_note ? 'removed, with note' : 'clean';
});
let confirmation;
await check('order flow: add → fake id refused → preview → place → reuse refused → track', async () => {
  must((await call('add_to_cart', { dish_id: 'D0001' })).total > 0, 'add failed');
  must(
    (await call('place_order', { confirmation_id: 'cf_fake' })).error === 'invalid_confirmation',
    'fake id accepted',
  );
  confirmation = (await call('preview_order')).confirmation_id;
  const order = await call('place_order', { confirmation_id: confirmation });
  must(order.status === 'PLACED', `place: ${JSON.stringify(order).slice(0, 80)}`);
  must(
    (await call('place_order', { confirmation_id: confirmation })).error === 'invalid_confirmation',
    'reuse accepted',
  );
  const t = await call('track_order', { order_id: order.order_id });
  return `order #${order.order_id} ${t.status}`;
});
await check('Genie answers an account question without the AI', async () => {
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message: 'how much did I spend today?' }),
  });
  const text = await r.text();
  must(/You spent/.test(text), text.slice(0, 120));
  return 'answered from the database';
});
if (process.argv.includes('--ai'))
  await check('Genie AI reply (uses LLM quota)', async () => {
    const r = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'a paneer dish under 400' }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await r.text();
    must(!/"type":"error"/.test(text), text.match(/"message":"([^"]+)/)?.[1] ?? 'error event');
    must(/"type":"preview"/.test(text), 'no preview shown');
    return 'searched, added and previewed';
  });

await mcp?.close();
for (const [status, name, detail, ms] of results)
  console.log(`${status}  ${name.padEnd(76)} ${String(ms).padStart(6)} ms  ${detail}`);
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(failed ? `\n${failed} check(s) failed.` : `\nAll ${results.length} checks passed against ${base}`);
process.exit(failed ? 1 : 0);
