import express from 'express';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { makeCommerce, AppError } from './commerce.js';
import { z } from 'zod';
import { mcpHandler, INPUTS } from './mcp.js';
import { Genie, transcribe, friendlyError } from './agent.js';

const STATUS = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  conflict: 409,
  cart_conflict: 409,
  cart_changed: 409,
  restaurant_closed: 422,
  not_deliverable: 422,
  guardrail_blocked: 422,
  empty_cart: 422,
  invalid_confirmation: 422,
  confirmation_expired: 422,
  cannot_loosen: 403,
  demo_account: 403,
  order_too_large: 422,
  total_ack_required: 422,
  not_cancellable: 409,
};

// The visitor's address. Render sits behind Cloudflare, so req.ip there is a proxy address that changes between
// requests; Cloudflare sets CF-Connecting-IP itself. Elsewhere a client could fake that header, so it is ignored.
const clientIp = (req) => (process.env.RENDER && req.get('cf-connecting-ip')) || req.ip;

// Fixed-window rate limit, in memory (one process), per client IP unless keyOf says otherwise. Enough to stop password
// guessing and runaway clients; a shared store (Redis) would be needed with several instances.
function rateLimit(max, windowMs, keyOf = clientIp) {
  const hits = new Map();
  return (req, res, next) => {
    const t = Date.now();
    if (hits.size > 10_000) hits.clear(); // bound memory
    const key = keyOf(req);
    const h = hits.get(key);
    if (!h || t - h.start > windowMs) hits.set(key, { start: t, n: 1 });
    else if (++h.n > max) {
      res.set('Retry-After', String(Math.ceil((h.start + windowMs - t) / 1000)));
      return res
        .status(429)
        .json({ error: 'rate_limited', message: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}

// REST input is checked against the same zod schemas as the MCP tools: a wrong type is a 400, never a crash.
// Unknown fields are dropped.
function parse(shape, data) {
  const r = z.object(shape).safeParse(data ?? {});
  if (r.success) return r.data;
  const why = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
  throw new AppError('bad_request', `Invalid input (${why})`.slice(0, 300));
}

// Server-sent event streams (chat replies, live order updates); X-Accel-Buffering stops proxies holding them back.
const STREAM_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' };

export function createApp({ dbPath, simulator = true } = {}) {
  const commerce = makeCommerce(openDb(dbPath));
  if (simulator) commerce.startSimulator();
  const app = express();
  app.disable('x-powered-by');
  // Security headers on every response. The page's script and styles are inline, hence 'unsafe-inline' there;
  // everything else is limited to this origin. frame-ancestors 'none' + X-Frame-Options stop clickjacking.
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
      ...(req.secure && { 'Strict-Transport-Security': 'max-age=15552000; includeSubDomains' }),
    });
    next();
  });
  // Behind a hosting proxy, trust its X-Forwarded-* headers: real client IP for rate limits, HTTPS for the Secure cookie.
  // Render and Railway set RENDER / RAILWAY_ENVIRONMENT themselves, so this works even if NODE_ENV is forgotten.
  const { NODE_ENV, RENDER, RAILWAY_ENVIRONMENT, TRUST_PROXY } = process.env;
  if (NODE_ENV === 'production' || RENDER || RAILWAY_ENVIRONMENT || TRUST_PROXY) app.set('trust proxy', 1);
  const authLimit = rateLimit(10, 60_000); // signup/login: 10 a minute per IP
  // Per account as well, so guessing one person's password from many addresses is limited too.
  const loginLimit = rateLimit(10, 60_000, (req) =>
    String(req.body?.email ?? '')
      .trim()
      .toLowerCase()
      .slice(0, 200),
  );
  const chatLimit = rateLimit(30, 60_000); // each chat message costs LLM tokens
  app.use(express.json({ limit: '100kb' }));

  const tokenOf = (req) =>
    /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1] ||
    /(?:^|;\s*)tw=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const auth = (req, res, next) => {
    req.user = commerce.userForToken(tokenOf(req));
    req.user ? next() : res.status(401).json({ error: 'unauthorized', message: 'sign in first' });
  };
  const h = (fn) => (req, res) => {
    try {
      res.json(fn(req));
    } catch (e) {
      if (!(e instanceof AppError)) {
        console.error(e);
        return res.status(500).json({ error: 'internal' });
      }
      res.status(STATUS[e.code] || 400).json({ error: e.code, message: e.message });
    }
  };
  // Secure whenever the request came over HTTPS (behind a proxy too, via trust proxy), not only if NODE_ENV is set.
  const session = (req, res, user) => {
    const token = commerce.issueToken(user.id);
    const secure = req.secure || process.env.NODE_ENV === 'production';
    res.set('Set-Cookie', `tw=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure ? '; Secure' : ''}`);
    return { token, user: commerce.publicUser(user) };
  };

  // ---- auth & profile (M1) ----
  app.post('/api/auth/signup', authLimit, (req, res) =>
    h(() => session(req, res, commerce.createUser(req.body || {})))(req, res),
  );
  app.post('/api/auth/login', authLimit, loginLimit, (req, res) =>
    h(() => session(req, res, commerce.login(req.body?.email, req.body?.password)))(req, res),
  );
  app.post('/api/auth/logout-all', auth, (req, res) => {
    if (commerce.isDemoUser(req.user))
      return res.status(403).json({ error: 'demo_account', message: 'Demo accounts are shared; log out here only.' });
    commerce.revokeAllTokens(req.user.id); // "log out everywhere": every device and MCP client
    res.set('Set-Cookie', 'tw=; Path=/; Max-Age=0').json({ ok: true });
  });
  app.post('/api/auth/logout', auth, (req, res) => {
    commerce.revokeToken(tokenOf(req));
    res.set('Set-Cookie', 'tw=; Path=/; Max-Age=0').json({ ok: true });
  });
  app.get(
    '/api/me',
    auth,
    h((req) => commerce.getProfile(req.user)),
  );
  app.patch(
    '/api/me',
    auth,
    h((req) => commerce.updateProfile(req.user.id, req.body || {})),
  );

  // Required by the graders: fresh user with the given profile, token usable as MCP bearer.
  app.post(
    '/api/eval/token',
    rateLimit(120, 60_000), // generous: graders create many test users, but no unbounded account creation
    h((req) => {
      const user = commerce.createUser({
        ...(req.body || {}),
        email: `eval_${randomBytes(6).toString('hex')}@eval.twiggy`,
        password: randomBytes(16).toString('hex'),
      });
      return { token: commerce.issueToken(user.id), user: commerce.publicUser(user) };
    }),
  );

  // ---- commerce REST (M2) ----
  // Query strings are text: convert, then let the schema reject anything that isn't a valid number or boolean.
  const num = (v) => (v === undefined ? undefined : Number(v));
  const bool = (v) => (v === undefined ? undefined : v === 'true' ? true : v === 'false' ? false : v);
  app.get(
    '/api/restaurants',
    auth,
    h((req) =>
      commerce.searchRestaurants(
        req.user,
        parse(INPUTS.search_restaurants, {
          ...req.query,
          veg_only: bool(req.query.veg_only),
          include_closed: bool(req.query.include_closed),
          max_price: num(req.query.max_price),
          min_rating: num(req.query.min_rating),
          max_eta_minutes: num(req.query.max_eta_minutes),
          min_spice: num(req.query.min_spice),
          max_spice: num(req.query.max_spice),
          limit: num(req.query.limit),
          exclude_allergens: req.query.exclude_allergens?.split?.(','),
          dishes: req.query.dishes?.split?.(','),
        }),
      ),
    ),
  );
  app.get(
    '/api/restaurants/:id/menu',
    auth,
    h((req) => commerce.getMenu(req.user, req.params.id)),
  );
  app.get(
    '/api/cart',
    auth,
    h((req) => commerce.viewCart(req.user)),
  );
  app.post(
    '/api/cart/items',
    auth,
    h((req) => commerce.addToCart(req.user, parse(INPUTS.add_to_cart, req.body))),
  );
  app.patch(
    '/api/cart/items/:dishId',
    auth,
    h((req) =>
      commerce.updateCartItem(
        req.user,
        parse(INPUTS.update_cart_item, { dish_id: req.params.dishId, quantity: req.body?.quantity }),
      ),
    ),
  );
  app.delete(
    '/api/cart',
    auth,
    h((req) => commerce.clearCart(req.user)),
  );
  app.post(
    '/api/orders/preview',
    auth,
    h((req) => commerce.previewOrder(req.user)),
  );
  app.post(
    '/api/orders',
    auth,
    h((req) => commerce.placeOrder(req.user, parse(INPUTS.place_order, req.body))),
  );
  app.get(
    '/api/orders',
    auth,
    h((req) => commerce.listOrders(req.user)),
  );
  app.get(
    '/api/orders/:id',
    auth,
    h((req) => commerce.getOrder(req.user, req.params.id)),
  );
  app.post(
    '/api/orders/:id/cancel',
    auth,
    h((req) => commerce.cancelOrder(req.user, req.params.id)),
  );

  // Live order status (G3), pushed over SSE.
  // At most 3 live streams per user (a new one closes the oldest) and 1,000 overall: open connections cost sockets.
  const streams = new Map(); // userId -> [res]
  let openStreams = 0;
  app.get('/api/events', auth, (req, res) => {
    if (openStreams >= 1000)
      return res.status(503).json({ error: 'busy', message: 'Too many live connections; try again soon.' });
    const mine = streams.get(req.user.id) ?? [];
    if (mine.length >= 3) mine.shift().end();
    mine.push(res);
    streams.set(req.user.id, mine);
    openStreams++;
    res.set({ ...STREAM_HEADERS, Connection: 'keep-alive' }).flushHeaders();
    const on = (userId, order) => userId === req.user.id && res.write(`data: ${JSON.stringify(order)}\n\n`);
    commerce.events.on('order', on);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      commerce.events.off('order', on);
      clearInterval(ping);
      openStreams--;
      const list = streams.get(req.user.id) ?? [];
      if (list.includes(res)) list.splice(list.indexOf(res), 1);
      if (!list.length) streams.delete(req.user.id);
    });
  });

  // ---- MCP (M3) ----
  // Browser-based MCP clients (e.g. the web MCP Inspector) need CORS. Safe here: /mcp only accepts a bearer token,
  // never the login cookie, so another site can't act as a signed-in user.
  app.use('/mcp', (req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.all('/mcp', mcpHandler(commerce));

  // For the hosting platform's health checks and uptime pings: cheap, no auth, touches the database.
  app.get('/healthz', (req, res) => res.json({ ok: true, restaurants: commerce.CITIES.length > 0 }));

  // ---- Genie chat (M4), streamed as SSE ----
  const genie = new Genie(commerce);
  app.post('/api/chat', chatLimit, auth, async (req, res) => {
    res.set(STREAM_HEADERS).flushHeaders();
    const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      await genie.turn({
        user: req.user,
        token: tokenOf(req),
        baseUrl: `http://127.0.0.1:${req.socket.localPort}`,
        text: String(req.body?.message || '').slice(0, 2000),
        onEvent: send,
      });
    } catch (e) {
      console.error(e);
      send({ type: 'error', message: friendlyError(e) }); // details are in the log above
    }
    res.end();
  });
  app.post('/api/chat/reset', auth, (req, res) => {
    genie.reset(req.user.id);
    res.json({ ok: true });
  });
  app.get(
    '/api/chat/history',
    auth,
    h((req) => genie.history(req.user.id)),
  );
  app.get(
    '/api/chats',
    auth,
    h((req) => commerce.listChats(req.user.id)),
  );
  app.post(
    '/api/chats/:id/open',
    auth,
    h((req) => {
      commerce.openChat(req.user.id, req.params.id);
      return genie.history(req.user.id);
    }),
  );

  // Voice in: raw audio body (any audio/* type the browser records), Whisper transcription out.
  app.post('/api/transcribe', chatLimit, auth, express.raw({ type: 'audio/*', limit: '20mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length)
      return res
        .status(400)
        .json({ error: 'bad_request', message: 'send audio as the request body with an audio/* content-type' });
    try {
      res.json(await transcribe(req.body, req.headers['content-type'].split(';')[0]));
    } catch (e) {
      console.error(e);
      res.status(502).json({
        error: 'stt_failed',
        message: "Sorry, I couldn't understand that recording. Please try again or type.",
      });
    }
  });

  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));

  // Last stop for errors Express raises itself (malformed JSON, body too large...): always JSON, never a stack trace.
  // Express recognises an error handler by its four arguments, so `_next` stays even though it's unused.
  app.use((err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    const message =
      err.type === 'entity.parse.failed'
        ? 'Request body is not valid JSON.'
        : status === 413
          ? 'Request body is too large.'
          : status < 500
            ? 'Bad request.'
            : 'Something went wrong on our side.';
    res.status(status).json({ error: status < 500 ? 'bad_request' : 'internal', message });
  });
  return { app, commerce, genie };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const { app, commerce } = createApp();
  if (process.env.DEMO_ACCOUNTS !== 'off') commerce.seedDemoAccounts(); // logins listed in the README
  app.listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP: /mcp)`));
}
