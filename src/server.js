import express from 'express';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { makeCommerce, AppError } from './commerce.js';
import { mcpHandler } from './mcp.js';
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
  total_ack_required: 422,
  not_cancellable: 409,
};

// Fixed-window rate limit per client IP, in memory (one process). Enough to stop password guessing and runaway
// clients; a shared store (Redis) would be needed with several instances.
function rateLimit(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const t = Date.now();
    if (hits.size > 10_000) hits.clear(); // bound memory
    const h = hits.get(req.ip);
    if (!h || t - h.start > windowMs) hits.set(req.ip, { start: t, n: 1 });
    else if (++h.n > max) {
      res.set('Retry-After', String(Math.ceil((h.start + windowMs - t) / 1000)));
      return res
        .status(429)
        .json({ error: 'rate_limited', message: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}

export function createApp({ dbPath, simulator = true } = {}) {
  const commerce = makeCommerce(openDb(dbPath));
  if (simulator) commerce.startSimulator();
  const app = express();
  app.disable('x-powered-by');
  if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1); // real client IP behind Render/Railway's proxy
  const authLimit = rateLimit(10, 60_000); // signup/login: 10 a minute per IP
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
  const session = (res, user) => {
    const token = commerce.issueToken(user.id);
    res.set(
      'Set-Cookie',
      `tw=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`,
    );
    return { token, user: commerce.publicUser(user) };
  };

  // ---- auth & profile (M1) ----
  app.post('/api/auth/signup', authLimit, (req, res) =>
    h(() => session(res, commerce.createUser(req.body || {})))(req, res),
  );
  app.post('/api/auth/login', authLimit, (req, res) =>
    h(() => session(res, commerce.login(req.body?.email, req.body?.password)))(req, res),
  );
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
  const num = (v) => (v === undefined ? undefined : Number(v));
  app.get(
    '/api/restaurants',
    auth,
    h((req) =>
      commerce.searchRestaurants(req.user, {
        ...req.query,
        veg_only: req.query.veg_only === 'true',
        include_closed: req.query.include_closed === 'true',
        max_price: num(req.query.max_price),
        min_rating: num(req.query.min_rating),
        max_eta_minutes: num(req.query.max_eta_minutes),
        min_spice: num(req.query.min_spice),
        max_spice: num(req.query.max_spice),
        limit: num(req.query.limit),
        exclude_allergens: req.query.exclude_allergens?.split(','),
      }),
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
    h((req) => commerce.addToCart(req.user, req.body || {})),
  );
  app.patch(
    '/api/cart/items/:dishId',
    auth,
    h((req) => commerce.updateCartItem(req.user, { dish_id: req.params.dishId, quantity: Number(req.body?.quantity) })),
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
    h((req) => commerce.placeOrder(req.user, req.body || {})),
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
  app.get('/api/events', auth, (req, res) => {
    res
      .set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      .flushHeaders();
    const on = (userId, order) => userId === req.user.id && res.write(`data: ${JSON.stringify(order)}\n\n`);
    commerce.events.on('order', on);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      commerce.events.off('order', on);
      clearInterval(ping);
    });
  });

  // ---- MCP (M3) ----
  app.all('/mcp', mcpHandler(commerce));

  // ---- Genie chat (M4), streamed as SSE ----
  const genie = new Genie(commerce);
  app.post('/api/chat', chatLimit, auth, async (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }).flushHeaders();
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
  return { app, commerce, genie };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  createApp().app.listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP: /mcp)`));
}
