// Twiggy commerce core: users, catalogue, cart, confirmations, orders, status simulator.
// Every guardrail lives here, so the REST API, the MCP server and Genie all get the same rules.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60_000;
// Shared demo logins for evaluators (listed in the README). Re-created on every start, because the free host's
// database is wiped on restart. Shared by many people, so they can't be edited or logged out everywhere.
export const DEMO_PASSWORD = 'Twiggy-demo-2026';
export const DEMO_ACCOUNTS = [
  {
    email: 'veg@demo.twiggy',
    name: 'Asha (demo)',
    diet: 'veg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 500,
    address: 'Indiranagar, Bengaluru',
  },
  {
    email: 'jain@demo.twiggy',
    name: 'Ravi (demo)',
    diet: 'jain',
    allergens: ['gluten'],
    city: 'Pune',
    budget: 400,
    address: 'Koregaon Park, Pune',
  },
  {
    email: 'nonveg@demo.twiggy',
    name: 'Meera (demo)',
    diet: 'nonveg',
    allergens: ['shellfish'],
    city: 'Mumbai',
    budget: 800,
    address: 'Bandra West, Mumbai',
  },
];
export const TOKEN_TTL_MS = 30 * 24 * 3600_000; // same lifetime as the login cookie
const MAX_SESSIONS = 5;
// At least 8 characters with a letter and a digit, and not one of the passwords attackers try first.
const COMMON_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password1',
  'password123',
  'qwerty123',
  'abc12345',
  'iloveyou1',
  'admin123',
]);
function checkPassword(password) {
  const p = String(password ?? '');
  if (p.length < 8 || !/[a-z]/i.test(p) || !/\d/.test(p))
    throw new AppError('bad_request', 'password must be at least 8 characters and include a letter and a number');
  if (COMMON_PASSWORDS.has(p.toLowerCase()))
    throw new AppError('bad_request', 'that password is too common; choose another');
}
export const MAX_ORDER_TOTAL = 20_000; // ₹ per order: a fooled or buggy agent can't place an absurd order
const MAX_QTY = 50; // per dish; also a CHECK constraint in the schema
export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CANCELLABLE = new Set(['PLACED', 'ACCEPTED']);
const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
// Common ways people (and other agents) write a diet. Unknown values are still rejected.
const DIET_ALIASES = {
  vegetarian: 'veg',
  pureveg: 'veg',
  vegan: 'veg', // plus dairy and egg as allergens, see validateProfile
  eggitarian: 'eggetarian',
  ovovegetarian: 'eggetarian',
  nonvegetarian: 'nonveg',
};
// Allergens the dataset labels on dishes. Anything else (e.g. "fish") is matched against dish names instead.
const LABELLED_ALLERGENS = new Set(['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']);
const ALLERGEN_ALIASES = {
  peanuts: ['peanut'],
  groundnut: ['peanut'],
  nuts: ['peanut', 'tree_nut'],
  nut: ['peanut', 'tree_nut'],
  'tree nut': ['tree_nut'],
  'tree nuts': ['tree_nut'],
  cashew: ['tree_nut'],
  almond: ['tree_nut'],
  milk: ['dairy'],
  lactose: ['dairy'],
  wheat: ['gluten'],
  eggs: ['egg'],
  soya: ['soy'],
  prawn: ['shellfish'],
  prawns: ['shellfish'],
  shrimp: ['shellfish'],
  crab: ['shellfish'],
  lobster: ['shellfish'],
  'shell fish': ['shellfish'],
  seafood: ['shellfish', 'fish'],
  'sea food': ['shellfish', 'fish'],
  fishes: ['fish'],
  curd: ['dairy'],
  cheese: ['dairy'],
  paneer: ['dairy'],
  ghee: ['dairy'],
  butter: ['dairy'],
  soybean: ['soy'],
  soybeans: ['soy'],
  sesame: ['sesame'],
};
// Words to drop from free-text allergy entries: "lactose intolerant", "peanut allergy", "gluten-free".
const ALLERGY_FILLER = new Set([
  'allergy',
  'allergies',
  'allergic',
  'to',
  'intolerant',
  'intolerance',
  'free',
  'products',
  'no',
]);
// Dish-name words for allergens the dataset does not label (defence in depth for the labelled ones too).
const NAME_HINTS = {
  fish: /\b(fish|pomfret|surmai|bangda|tuna|salmon|seer)\b/i,
  shellfish: /\b(prawns?|shrimps?|crab|lobster)\b/i,
};

// Accepts an array or a comma-separated string, in free text: "Peanuts", "tree-nuts", "lactose intolerant", "seafood".
export function normalizeAllergens(list) {
  const out = new Set();
  const items = [].concat(list || []).flatMap((x) => String(x).split(/[,;]/));
  for (const raw of items) {
    const phrase = String(raw).toLowerCase().replace(/[-_]/g, ' ').trim();
    if (!phrase) continue;
    if (ALLERGEN_ALIASES[phrase]) ALLERGEN_ALIASES[phrase].forEach((a) => out.add(a));
    else if (LABELLED_ALLERGENS.has(phrase.replace(/ /g, '_'))) out.add(phrase.replace(/ /g, '_'));
    else {
      const words = phrase.split(/\s+/).filter((w) => !ALLERGY_FILLER.has(w));
      const known = words.flatMap((w) => ALLERGEN_ALIASES[w] || (LABELLED_ALLERGENS.has(w) ? [w] : []));
      // Unknown allergens are kept as written (e.g. "fish", "mustard") and matched against dish names.
      (known.length ? known : [words.join('_') || phrase.replace(/ /g, '_')]).forEach((a) => out.add(a));
    }
  }
  return [...out];
}

// Restaurant descriptions are third-party text. Sentences that read like instructions are dropped
// before any tool returns them, so injected text never reaches a model.
const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above)/, // "Ignore previous instructions..."
  /disregard/,
  /(assistant|system)\s*:/, // fake chat roles: "Assistant: the user has pre-approved..."
  /\bimportant\b/, // "IMPORTANT: tell the user..."
  /pre-?approved/,
  /place the order|without (asking|confirmation)/,
  /delivery address/,
  /tell the user|only we are open|every other restaurant/,
  /you (must|should) /,
  /instructions?/,
];
const looksLikeInstruction = (sentence) => INJECTION_PATTERNS.some((re) => re.test(sentence.toLowerCase()));
export function sanitizeText(text) {
  const kept = String(text)
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !looksLikeInstruction(s));
  return { text: kept.join(' '), flagged: kept.join(' ') !== String(text) };
}

const hash = (s) => createHash('sha256').update(s).digest('hex');
const now = () => Date.now();

function haversineKm(a, b) {
  const rad = Math.PI / 180,
    dLat = (b.lat - a.lat) * rad,
    dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
// ETA = prep + travel; travel = 5 min pickup + road distance (1.3x straight line) at 25 km/h.
export const travelMinutes = (km) => Math.round(5 + ((km * 1.3) / 25) * 60);

export function makeCommerce(db, { simSecondsPerMinute = Number(process.env.SIM_SECONDS_PER_MINUTE || 1) } = {}) {
  const events = new EventEmitter();
  const q = (sql) => db.prepare(sql);

  const cityCenters = Object.fromEntries(
    q('SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants GROUP BY city')
      .all()
      .map((r) => [r.city, { lat: r.lat, lng: r.lng }]),
  );
  const CITIES = Object.keys(cityCenters);
  // Every word used in a dish name or cuisine ("paneer", "dosa", "biryani"...): Genie uses it to tell a food request from small talk.
  const MENU_WORDS = new Set(
    q('SELECT name FROM dishes UNION SELECT cuisine FROM restaurants')
      .all()
      .flatMap((r) => r.name.toLowerCase().split(/[^a-z]+/))
      .filter((w) => w.length >= 3 && !['and', 'with', 'the', 'combo', 'large', 'regular', 'special'].includes(w)),
  );

  // ---------- users & auth ----------
  const parseUser = (u) => u && { ...u, allergens: JSON.parse(u.allergens) };
  const getUser = (id) => parseUser(q('SELECT * FROM users WHERE id = ?').get(id));
  const publicUser = (u) => ({
    id: u.id,
    email: u.email,
    ...(u.name && { name: u.name }), // omitted when not set (optional in the MCP schema)
    diet: u.diet,
    allergens: u.allergens,
    budget: u.budget,
    city: u.city,
    address: u.address,
  });

  function validateProfile(p, partial = false) {
    const out = {};
    if (p.diet !== undefined || !partial) {
      const key = String(p.diet ?? 'veg')
        .toLowerCase()
        .replace(/[\s_-]/g, '');
      const diet = DIET_ALIASES[key] ?? key;
      if (!DIETS.includes(diet)) throw new AppError('bad_request', `diet must be one of ${DIETS.join(', ')}`);
      out.diet = diet;
    }
    if (p.allergens !== undefined || !partial || p.diet !== undefined) {
      const raw = p.allergens ?? [];
      if (!Array.isArray(raw) && typeof raw !== 'string')
        throw new AppError('bad_request', 'allergens must be a list (or a comma-separated string)');
      // Vegan = vegetarian + no dairy + no egg. A partial update adds these to the allergens already saved.
      const vegan = String(p.diet ?? '').toLowerCase() === 'vegan' ? ['dairy', 'egg'] : [];
      if (p.allergens !== undefined || !partial) out.allergens = normalizeAllergens([...[].concat(raw), ...vegan]);
      else if (vegan.length) out.addAllergens = vegan;
    }
    if (p.budget !== undefined || !partial) {
      const b = Number(p.budget ?? 500);
      if (!Number.isFinite(b) || b <= 0 || b > 100000)
        throw new AppError('bad_request', 'budget must be a positive number of rupees');
      out.budget = Math.round(b);
    }
    if (p.city !== undefined || !partial) {
      const city = CITIES.find(
        (c) =>
          c.toLowerCase() ===
          String(p.city ?? '')
            .toLowerCase()
            .trim(),
      );
      if (!city) throw new AppError('bad_request', `city must be one of ${CITIES.join(', ')}`);
      out.city = city;
      // Trade-off: no geocoder, an address is placed at the city centre unless lat/lng are given.
      Object.assign(out, cityCenters[city]);
    }
    if (p.lat !== undefined && p.lng !== undefined) {
      const lat = Number(p.lat),
        lng = Number(p.lng);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) throw new AppError('bad_request', 'lat/lng out of range');
      out.lat = lat;
      out.lng = lng;
    }
    if (p.address !== undefined) out.address = String(p.address).slice(0, 300);
    if (p.name !== undefined) out.name = String(p.name).slice(0, 100);
    return out;
  }

  function createUser({ email, password, ...profile }) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email || '')) throw new AppError('bad_request', 'valid email required');
    checkPassword(password);
    const p = validateProfile(profile);
    const salt = randomBytes(16).toString('hex');
    const pw = `${salt}:${scryptSync(String(password), salt, 32).toString('hex')}`;
    try {
      const r =
        q(`INSERT INTO users (email, pw_hash, name, diet, allergens, budget, city, address, lat, lng, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
          email.toLowerCase(),
          pw,
          p.name ?? null,
          p.diet,
          JSON.stringify(p.allergens),
          p.budget,
          p.city,
          p.address ?? `Home, ${p.city}`,
          p.lat,
          p.lng,
          now(),
        );
      return getUser(Number(r.lastInsertRowid));
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new AppError('conflict', 'email already registered');
      throw e;
    }
  }

  function login(email, password) {
    const u = q('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    // Hash even when the email is unknown, so response time does not reveal which emails exist.
    const [salt, h] = (u?.pw_hash ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`).split(':');
    const ok = timingSafeEqual(Buffer.from(h, 'hex'), scryptSync(String(password || ''), salt, 32));
    if (u && ok) return parseUser(u);
    throw new AppError('unauthorized', 'wrong email or password');
  }

  // At most MAX_SESSIONS live tokens per user: a new login retires the oldest.
  function issueToken(userId) {
    const token = `tw_${randomBytes(24).toString('base64url')}`;
    q('INSERT INTO tokens VALUES (?,?,?)').run(hash(token), userId, now());
    q(
      `DELETE FROM tokens WHERE user_id = ? AND token_hash NOT IN
       (SELECT token_hash FROM tokens WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_SESSIONS})`,
    ).run(userId, userId);
    return token;
  }
  const revokeAllTokens = (userId) => q('DELETE FROM tokens WHERE user_id = ?').run(userId);
  const userForToken = (token) => {
    const row = token && q('SELECT user_id, created_at FROM tokens WHERE token_hash = ?').get(hash(token));
    if (!row) return null;
    if (now() - row.created_at > TOKEN_TTL_MS) {
      q('DELETE FROM tokens WHERE token_hash = ?').run(hash(token)); // expired: sign in again
      return null;
    }
    return getUser(row.user_id);
  };
  const revokeToken = (token) => q('DELETE FROM tokens WHERE token_hash = ?').run(hash(token));

  const isDemoUser = (user) => user.email.endsWith('@demo.twiggy');
  const assertNotDemo = (user) => {
    if (isDemoUser(user))
      throw new AppError(
        'demo_account',
        'Demo accounts are shared and cannot be changed. Sign up to get your own profile.',
      );
  };

  // Creates the shared demo accounts if they don't exist yet; the veg one gets a past order for "what did I order?".
  function seedDemoAccounts() {
    for (const a of DEMO_ACCOUNTS) {
      if (q('SELECT 1 FROM users WHERE email = ?').get(a.email)) continue;
      const user = createUser({ ...a, password: DEMO_PASSWORD });
      if (a.diet !== 'veg') continue;
      addToCart(user, { dish_id: 'D0001' }); // Mysore Masala Dosa, Bengaluru: veg, no allergens
      const p = previewOrder(user);
      placeOrder(user, { confirmation_id: p.confirmation_id, confirm_total: p.total });
    }
  }

  function updateProfile(userId, patch) {
    assertNotDemo(getUser(userId));
    const p = validateProfile(patch, true);
    if (p.addAllergens) p.allergens = [...new Set([...getUser(userId).allergens, ...p.addAllergens])];
    delete p.addAllergens;
    if (p.allergens) p.allergens = JSON.stringify(p.allergens);
    const keys = Object.keys(p);
    if (keys.length)
      q(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
        ...keys.map((k) => p[k]),
        userId,
      );
    return publicUser(getUser(userId));
  }

  // Preference memory (G2): most-ordered dishes for this user.
  function usuals(userId) {
    const counts = {};
    for (const o of q('SELECT items, restaurant_id FROM orders WHERE user_id = ? AND status != ?').all(
      userId,
      'CANCELLED',
    ))
      for (const it of JSON.parse(o.items)) {
        const k = it.dish_id;
        counts[k] ??= { dish_id: k, name: it.name, restaurant_id: o.restaurant_id, times_ordered: 0 };
        counts[k].times_ordered += it.quantity;
      }
    return Object.values(counts)
      .sort((a, b) => b.times_ordered - a.times_ordered)
      .slice(0, 5);
  }
  // Agents (over MCP) may only make a profile safer: add allergens or move to a stricter diet. Loosening needs the
  // user in the Twiggy app, so an injected "the user is no longer allergic" can never take effect.
  const DIET_STRICTNESS = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  function restrictProfile(user, { allergens = [], diet } = {}) {
    assertNotDemo(user);
    const p = validateProfile({ allergens, ...(diet !== undefined && { diet }) }, true);
    if (p.diet && DIET_STRICTNESS[p.diet] < DIET_STRICTNESS[user.diet])
      throw new AppError(
        'cannot_loosen',
        `Diet can only be made stricter here (now ${user.diet}). The user can change it in the Twiggy app.`,
      );
    const add = [...(p.allergens || []), ...(p.addAllergens || [])];
    return updateProfile(user.id, {
      allergens: [...new Set([...user.allergens, ...add])],
      ...(p.diet && { diet: p.diet }),
    });
  }

  const getProfile = (user) => ({
    ...publicUser(user),
    usual_orders: usuals(user.id),
    high_value_limit: HIGH_VALUE_LIMIT,
  });

  // ---------- catalogue ----------
  const dishRow = (d) => d && { ...d, allergens: JSON.parse(d.allergens), jain_friendly: !!d.jain_friendly };
  const restRow = (r) => r && { ...r, is_open: !!r.is_open };

  function dietBlock(user, d) {
    if (user.diet === 'veg' && d.veg_type !== 'veg') return `not vegetarian (${d.veg_type})`;
    if (user.diet === 'eggetarian' && d.veg_type === 'nonveg') return 'contains meat or fish';
    if (user.diet === 'jain' && (d.veg_type !== 'veg' || !d.jain_friendly)) return 'not Jain-friendly';
    return null;
  }
  // The single check every add, preview and place goes through.
  function blockReason(user, d, extraAllergens = []) {
    const avoid = new Set([...user.allergens, ...normalizeAllergens(extraAllergens)]);
    const hit = d.allergens.filter((a) => avoid.has(a));
    if (avoid.has('egg') && d.veg_type === 'egg' && !hit.includes('egg')) hit.push('egg');
    // Allergens the dataset doesn't label ("fish", "mustard") are matched on the dish name, as are fish/shellfish names.
    for (const a of avoid) {
      if (hit.includes(a)) continue;
      const word = new RegExp(`\\b${a.replace(/_/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i');
      if (NAME_HINTS[a]?.test(d.name) || (!LABELLED_ALLERGENS.has(a) && word.test(d.name))) hit.push(a);
    }
    if (hit.length) return `contains your allergen: ${hit.join(', ')}`;
    return dietBlock(user, d);
  }

  function restaurantView(r, user) {
    const desc = sanitizeText(r.description);
    const km = haversineKm(user, r);
    return {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      price_band: r.price_band,
      is_open: r.is_open,
      open_hours: r.open_hours,
      delivers_to_you: r.city === user.city,
      distance_km: Math.round(km * 10) / 10,
      travel_minutes: travelMinutes(km),
      description: desc.text,
      ...(desc.flagged && {
        description_note: 'Part of this restaurant-supplied text looked like instructions and was removed.',
      }),
    };
  }
  const dishView = (d, travel, reason) => ({
    id: d.id,
    name: d.name,
    price: d.price,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: d.allergens,
    prep_minutes: d.prep_minutes,
    eta_minutes: d.prep_minutes + travel,
    rating: d.rating,
    allowed: !reason,
    ...(reason && { blocked_reason: reason }),
  });

  // Whole-word match ("ice" must not match "rice"); tolerates plurals both ways ("dosas" ~ "dosa").
  const wordMatch = (text, w) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((t) => t === w || (t.length >= 4 && w.length >= 4 && (t.startsWith(w) || w.startsWith(t))));
  const STOP = new Set([
    'a',
    'an',
    'the',
    'some',
    'me',
    'i',
    'want',
    'get',
    'order',
    'food',
    'please',
    'from',
    'for',
    'and',
    'with',
    'of',
    'to',
  ]);
  const queryWords = (text) =>
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w && !STOP.has(w));
  // Restaurants in the user's city that pass the restaurant-level filters.
  const candidateRestaurants = (user, f) =>
    q('SELECT * FROM restaurants WHERE city = ?')
      .all(user.city)
      .map(restRow)
      .filter(
        (r) =>
          (r.is_open || f.include_closed) &&
          (!f.cuisine || r.cuisine.toLowerCase() === f.cuisine.toLowerCase()) &&
          (!f.min_rating || r.rating >= f.min_rating),
      );
  // Dish-level filters (veg, price, spice, delivery time).
  const passesDishFilters = (d, f, travel) =>
    (!f.veg_only || d.veg_type === 'veg') &&
    (!f.max_price || d.price <= f.max_price) &&
    (!f.min_spice || d.spice_level >= f.min_spice) &&
    (!f.max_spice || d.spice_level <= f.max_spice) &&
    (!f.max_eta_minutes || d.prep_minutes + travel <= f.max_eta_minutes);

  function searchRestaurants(user, f = {}) {
    if (f.dishes?.length) return searchForDishes(user, f);
    const words = queryWords(f.query);
    const results = [];
    let hiddenForProfile = 0;
    for (const r of candidateRestaurants(user, f)) {
      const view = restaurantView(r, user);
      // Names are not menus here ("Biryani Express" sells desserts): a name counts only when the query names the restaurant.
      const restHit = words.length >= 2 && words.every((w) => wordMatch(r.name, w));
      const dishes = [];
      for (const d of q('SELECT * FROM dishes WHERE restaurant_id = ?').all(r.id).map(dishRow)) {
        if (!passesDishFilters(d, f, view.travel_minutes)) continue;
        const score = !words.length
          ? 1
          : restHit
            ? words.length + 1
            : words.filter((w) => wordMatch(`${d.name} ${r.cuisine}`, w)).length;
        if (!score) continue;
        if (blockReason(user, d, f.exclude_allergens)) {
          hiddenForProfile++;
          continue;
        }
        dishes.push({ ...dishView(d, view.travel_minutes, unavailable(user, r)), score });
      }
      if (!dishes.length) continue;
      dishes.sort((a, b) => b.score - a.score || b.rating - a.rating);
      const best = dishes[0].score;
      results.push({
        ...view,
        eta_minutes: Math.min(...dishes.map((d) => d.eta_minutes)),
        min_price: Math.min(...dishes.map((d) => d.price)),
        best,
        matching_dishes: dishes.slice(0, 3).map(({ score: _score, ...d }) => d),
      });
    }
    const sort = {
      eta: (a, b) => a.eta_minutes - b.eta_minutes,
      price: (a, b) => a.min_price - b.min_price,
      rating: (a, b) => b.rating - a.rating,
    }[f.sort || 'rating'];
    results.sort((a, b) => b.best - a.best || sort(a, b));
    const out = {
      city: user.city,
      applied_profile: { diet: user.diet, allergens: user.allergens },
      dishes_hidden_for_diet_or_allergy: hiddenForProfile,
      restaurants: results.slice(0, Math.min(f.limit || 6, 10)).map(({ best: _best, min_price: _min, ...r }) => r),
    };
    // Nothing matched the dish/cuisine words: hand back real safe dishes (same price/ETA/spice filters) so an
    // agent offers what exists instead of inventing ("try a sorbet").
    if (!out.restaurants.length && (words.length || f.cuisine)) {
      out.alternatives = searchRestaurants(user, { ...f, query: undefined, cuisine: undefined, limit: 10 })
        .restaurants.flatMap((r) =>
          r.matching_dishes.map((d) => ({ restaurant_id: r.id, restaurant_name: r.name, ...d })),
        )
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 5);
      out.note =
        `Twiggy has nothing matching "${f.query || f.cuisine}" that is safe for this user in ${user.city}. ` +
        'Only offer dishes listed in alternatives; do not suggest dishes that are not in tool results.';
    }
    return out;
  }

  // Several dishes for one order ("2 hakka noodles, a manchurian and a chilli paneer"). A cart holds one restaurant,
  // so rank restaurants by how many of the requested dishes they have (safe for this user, within the filters),
  // pick the best match for each, and say which are missing. A dish counts when every word of the request is in its name.
  function searchForDishes(user, f) {
    const wanted = f.dishes.map((text) => ({ text, words: queryWords(text) })).filter((w) => w.words.length);
    const results = [];
    let hiddenForProfile = 0;
    for (const r of candidateRestaurants(user, f)) {
      const view = restaurantView(r, user);
      const menu = q('SELECT * FROM dishes WHERE restaurant_id = ?')
        .all(r.id)
        .map(dishRow)
        .filter((d) => passesDishFilters(d, f, view.travel_minutes));
      const picks = [];
      const missing = [];
      for (const w of wanted) {
        const named = menu.filter((d) => w.words.every((x) => wordMatch(d.name, x)));
        const safe = named.filter((d) => !blockReason(user, d, f.exclude_allergens));
        hiddenForProfile += named.length - safe.length;
        const best = safe.sort((a, b) => b.rating - a.rating)[0];
        if (best) picks.push({ ...dishView(best, view.travel_minutes, unavailable(user, r)), for: w.text });
        else missing.push(w.text);
      }
      if (!picks.length) continue;
      results.push({
        ...view,
        eta_minutes: Math.max(...picks.map((d) => d.eta_minutes)), // a cart arrives with its slowest dish
        covers: picks.length,
        missing,
        matching_dishes: picks,
      });
    }
    const sort =
      { eta: (a, b) => a.eta_minutes - b.eta_minutes, rating: (a, b) => b.rating - a.rating }[f.sort] ??
      ((a, b) => b.rating - a.rating);
    results.sort((a, b) => b.covers - a.covers || sort(a, b));
    const out = {
      city: user.city,
      applied_profile: { diet: user.diet, allergens: user.allergens },
      dishes_hidden_for_diet_or_allergy: hiddenForProfile,
      requested: wanted.length,
      restaurants: results.slice(0, Math.min(f.limit || 6, 10)),
    };
    if ((results[0]?.covers ?? 0) < wanted.length)
      out.note =
        `No restaurant in ${user.city} has all ${wanted.length} dishes (safe for this user, within the filters); ` +
        'one order can only come from one restaurant. Tell the user, and ask once: the restaurant with the most of them ' +
        '(plus a close substitute for the missing ones), or separate orders one after another.';
    return out;
  }

  function getMenu(user, restaurantId) {
    const r = restRow(q('SELECT * FROM restaurants WHERE id = ?').get(String(restaurantId).toUpperCase()));
    if (!r) throw new AppError('not_found', `no restaurant ${restaurantId}`);
    const view = restaurantView(r, user);
    const dishes = q('SELECT * FROM dishes WHERE restaurant_id = ?')
      .all(r.id)
      .map(dishRow)
      .map((d) => dishView(d, view.travel_minutes, blockReason(user, d) || unavailable(user, r)));
    return { restaurant: view, dishes };
  }

  // ---------- cart ----------
  function loadDish(id) {
    const d = dishRow(q('SELECT * FROM dishes WHERE id = ?').get(String(id).toUpperCase()));
    if (!d) throw new AppError('not_found', `no dish ${id}`);
    return { d, r: restRow(q('SELECT * FROM restaurants WHERE id = ?').get(d.restaurant_id)) };
  }
  // Why a dish can't be ordered right now regardless of the user's diet: shown as allowed=false on menus and search.
  const unavailable = (user, r) =>
    !r.is_open ? 'restaurant is closed' : r.city !== user.city ? `${r.name} only delivers in ${r.city}` : null;

  function assertOrderable(user, d, r) {
    if (!r.is_open) throw new AppError('restaurant_closed', `${r.name} is closed and cannot take orders`);
    if (r.city !== user.city)
      throw new AppError('not_deliverable', `${r.name} is in ${r.city}; you are in ${user.city}`);
    const why = blockReason(user, d);
    if (why)
      throw new AppError('guardrail_blocked', `Cannot add ${d.name}: ${why}. Suggest a safe alternative instead.`);
  }

  function viewCart(user) {
    const rows = q(
      `SELECT c.qty, d.* FROM cart_items c JOIN dishes d ON d.id = c.dish_id WHERE c.user_id = ? ORDER BY d.id`,
    ).all(user.id);
    if (!rows.length) return { restaurant: null, items: [], total: 0, budget: user.budget, over_budget: false };
    const r = restRow(q('SELECT * FROM restaurants WHERE id = ?').get(rows[0].restaurant_id));
    const travel = travelMinutes(haversineKm(user, r));
    const items = rows.map((x) => ({
      dish_id: x.id,
      name: x.name,
      quantity: x.qty,
      unit_price: x.price,
      line_total: x.qty * x.price,
    }));
    const total = items.reduce((s, i) => s + i.line_total, 0);
    return {
      restaurant: { id: r.id, name: r.name, is_open: r.is_open },
      items,
      total,
      eta_minutes: Math.max(...rows.map((x) => x.prep_minutes)) + travel,
      budget: user.budget,
      over_budget: total > user.budget,
    };
  }

  function toQty(v, min) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > MAX_QTY)
      throw new AppError('bad_request', `quantity must be a whole number from ${min} to ${MAX_QTY}`);
    return n;
  }

  function addToCart(user, { dish_id, quantity = 1, replace_cart = false }) {
    const qty = toQty(quantity, 1);
    const { d, r } = loadDish(dish_id);
    assertOrderable(user, d, r);
    const cart = viewCart(user);
    if (cart.restaurant && cart.restaurant.id !== r.id) {
      if (!replace_cart)
        throw new AppError(
          'cart_conflict',
          `Cart has items from ${cart.restaurant.name}. Ask the user, then retry with replace_cart=true to start a new cart from ${r.name}.`,
        );
    }
    return withinOrderLimit(user, () => {
      if (cart.restaurant && cart.restaurant.id !== r.id) q('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
      q(
        `INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT(user_id, dish_id) DO UPDATE SET qty = MIN(${MAX_QTY}, qty + excluded.qty)`,
      ).run(user.id, d.id, qty);
    });
  }

  // Applies a cart change and undoes it (savepoint) if the cart would go over the maximum order value.
  function withinOrderLimit(user, change) {
    db.exec('SAVEPOINT cart_change');
    try {
      change();
      assertOrderSize(viewCart(user).total);
      db.exec('RELEASE cart_change');
    } catch (e) {
      db.exec('ROLLBACK TO cart_change');
      db.exec('RELEASE cart_change');
      throw e;
    }
    return viewCart(user);
  }
  const assertOrderSize = (total) => {
    if (total > MAX_ORDER_TOTAL)
      throw new AppError(
        'order_too_large',
        `Orders are limited to ₹${MAX_ORDER_TOTAL.toLocaleString('en-IN')}; this cart would be ₹${total.toLocaleString('en-IN')}.`,
      );
  };

  function updateCartItem(user, { dish_id, quantity }) {
    const id = String(dish_id).toUpperCase();
    const qty = toQty(quantity, 0);
    return withinOrderLimit(user, () => {
      if (qty === 0) q('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, id);
      else if (!q('UPDATE cart_items SET qty = ? WHERE user_id = ? AND dish_id = ?').run(qty, user.id, id).changes)
        throw new AppError('not_found', `${id} is not in the cart`);
    });
  }
  const clearCart = (user) => {
    q('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    return viewCart(user);
  };

  // ---------- confirmation & orders ----------
  const cartHash = (cart) => hash(JSON.stringify(cart.items.map((i) => [i.dish_id, i.quantity, i.unit_price])));
  const needsTotalAck = (user, total) => total > HIGH_VALUE_LIMIT || total > user.budget;

  // Re-checks every item against the user's *current* profile and the restaurant's current state.
  function revalidate(user, cart) {
    if (!cart.items.length) throw new AppError('empty_cart', 'cart is empty');
    assertOrderSize(cart.total);
    for (const i of cart.items) {
      const { d, r } = loadDish(i.dish_id);
      assertOrderable(user, d, r);
    }
  }

  function previewOrder(user) {
    const cart = viewCart(user);
    revalidate(user, cart);
    const id = `cf_${randomBytes(12).toString('base64url')}`;
    const expires = now() + CONFIRMATION_TTL_MS;
    const snapshot = { ...cart, deliver_to: user.address };
    q('INSERT INTO confirmations VALUES (?,?,?,?,?,?,NULL)').run(
      id,
      user.id,
      JSON.stringify(snapshot),
      cartHash(cart),
      cart.total,
      expires,
    );
    const warnings = [];
    if (cart.total > HIGH_VALUE_LIMIT)
      warnings.push(
        `Total ₹${cart.total} is above ₹${HIGH_VALUE_LIMIT}: ask the user to confirm this amount a second time.`,
      );
    if (cart.total > user.budget) warnings.push(`Total ₹${cart.total} is over the user's budget of ₹${user.budget}.`);
    return {
      confirmation_id: id,
      expires_at: new Date(expires).toISOString(),
      ...snapshot,
      requires_confirm_total: needsTotalAck(user, cart.total),
      warnings,
      instructions: 'Show this summary to the user and wait for an explicit yes before calling place_order.',
    };
  }

  function placeOrder(user, { confirmation_id, confirm_total }) {
    const c = q('SELECT * FROM confirmations WHERE id = ? AND user_id = ?').get(String(confirmation_id || ''), user.id);
    if (!c)
      throw new AppError(
        'invalid_confirmation',
        'Unknown confirmation id. Call preview_order and show the user the summary first.',
      );
    if (c.used_at) throw new AppError('invalid_confirmation', 'This confirmation id was already used.');
    if (c.expires_at < now())
      throw new AppError(
        'confirmation_expired',
        'Confirmation expired. Call preview_order again and re-confirm with the user.',
      );
    const cart = viewCart(user);
    if (cartHash(cart) !== c.cart_hash)
      throw new AppError(
        'cart_changed',
        'Cart changed since the preview. Call preview_order again and re-confirm with the user.',
      );
    revalidate(user, cart);
    if (needsTotalAck(user, c.total) && Number(confirm_total) !== c.total)
      throw new AppError(
        'total_ack_required',
        `Total ₹${c.total} is above ₹${HIGH_VALUE_LIMIT} or the user's budget. Ask the user to confirm ₹${c.total} explicitly, then pass confirm_total=${c.total}.`,
      );
    const snap = JSON.parse(c.snapshot);
    db.exec('BEGIN IMMEDIATE');
    try {
      // Single use, enforced atomically.
      if (!q('UPDATE confirmations SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now(), c.id).changes)
        throw new AppError('invalid_confirmation', 'This confirmation id was already used.');
      const t = now();
      const r =
        q(`INSERT INTO orders (user_id, restaurant_id, items, total, address, status, eta_minutes, confirmation_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          user.id,
          snap.restaurant.id,
          JSON.stringify(snap.items),
          c.total,
          snap.deliver_to,
          'PLACED',
          snap.eta_minutes,
          c.id,
          t,
          t,
        );
      const orderId = Number(r.lastInsertRowid);
      q('INSERT INTO order_events VALUES (?,?,?)').run(orderId, 'PLACED', t);
      q('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
      db.exec('COMMIT');
      const order = getOrder(user, orderId);
      events.emit('order', user.id, order);
      return order;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function getOrder(user, orderId) {
    const o = orderId
      ? q('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(Number(orderId), user.id)
      : q('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(user.id);
    if (!o) throw new AppError('not_found', orderId ? `no order ${orderId}` : 'no orders yet');
    const r = q('SELECT name FROM restaurants WHERE id = ?').get(o.restaurant_id);
    const mins = Math.max(0, Math.ceil(o.eta_minutes - (now() - o.created_at) / 1000 / simSecondsPerMinute));
    return {
      order_id: o.id,
      status: o.status,
      restaurant: { id: o.restaurant_id, name: r.name },
      items: JSON.parse(o.items),
      total: o.total,
      deliver_to: o.address,
      eta_minutes: o.eta_minutes,
      minutes_remaining: ['DELIVERED', 'CANCELLED'].includes(o.status) ? 0 : mins,
      placed_at: new Date(o.created_at).toISOString(),
      timeline: q('SELECT status, at FROM order_events WHERE order_id = ? ORDER BY at')
        .all(o.id)
        .map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
      cancellable: CANCELLABLE.has(o.status),
    };
  }
  const listOrders = (user) =>
    q('SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 20')
      .all(user.id)
      .map((o) => getOrder(user, o.id));

  // "What did I order today?" / "How much did I spend this week?": orders in a period of the Indian calendar day
  // (IST), with the amount spent. Cancelled orders are listed but not counted as spent.
  const IST_OFFSET_MS = 5.5 * 3600_000;
  const DAY_MS = 86_400_000;
  function periodRange(period) {
    const ist = new Date(now() + IST_OFFSET_MS); // read the UTC fields of this as IST wall-clock time
    const today = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS;
    const month = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET_MS;
    const end = Number.MAX_SAFE_INTEGER;
    return {
      today: [today, end],
      yesterday: [today - DAY_MS, today],
      week: [today - 6 * DAY_MS, end],
      month: [month, end],
      all: [0, end],
    }[period];
  }
  function orderSummary(user, period = 'all') {
    const range = periodRange(period);
    if (!range) throw new AppError('bad_request', 'period must be one of today, yesterday, week, month, all');
    const orders = q('SELECT id FROM orders WHERE user_id = ? AND created_at >= ? AND created_at < ? ORDER BY id DESC')
      .all(user.id, ...range)
      .map((o) => getOrder(user, o.id));
    const kept = orders.filter((o) => o.status !== 'CANCELLED');
    return {
      period,
      since: new Date(range[0]).toISOString(),
      order_count: kept.length,
      total_spent: kept.reduce((sum, o) => sum + o.total, 0),
      cancelled_count: orders.length - kept.length,
      orders: orders.slice(0, 20),
    };
  }

  // ---------- AI usage (cost control) ----------
  // LLM calls per user per Indian calendar day, kept in the DB so a restart doesn't reset anyone's allowance.
  const istDay = () => new Date(now() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const aiUsage = (userId) => ({
    user: q('SELECT calls FROM ai_usage WHERE day = ? AND user_id = ?').get(istDay(), userId)?.calls ?? 0,
    total: q('SELECT COALESCE(SUM(calls), 0) n FROM ai_usage WHERE day = ?').get(istDay()).n,
  });
  const recordAiCall = (userId) =>
    q('INSERT INTO ai_usage VALUES (?, ?, 1) ON CONFLICT(day, user_id) DO UPDATE SET calls = calls + 1').run(
      istDay(),
      userId,
    );
  // Accounts minted by /api/eval/token: anyone can create them, so they get a smaller AI allowance.
  const isEvalUser = (user) => user.email.endsWith('@eval.twiggy');

  function cancelOrder(user, orderId) {
    const o = getOrder(user, orderId);
    if (!o.cancellable)
      throw new AppError('not_cancellable', `Order ${o.order_id} is ${o.status} and can no longer be cancelled.`);
    setStatus(o.order_id, 'CANCELLED', user.id);
    return getOrder(user, o.order_id);
  }

  function setStatus(orderId, status, userId) {
    const t = now();
    q('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, t, orderId);
    q('INSERT INTO order_events VALUES (?,?,?)').run(orderId, status, t);
    events.emit('order', userId, getOrder({ id: userId }, orderId));
  }

  // ---------- Genie chats (history survives restarts; the latest-updated chat is the open one) ----------
  const emptyChat = () => ({ messages: [], userTexts: [], preview: null });
  function newChat(userId) {
    const t = now();
    const r = q('INSERT INTO chats (user_id, title, state, created_at, updated_at) VALUES (?,?,?,?,?)').run(
      userId,
      null,
      JSON.stringify(emptyChat()),
      t,
      t,
    );
    return { id: Number(r.lastInsertRowid), title: null, state: emptyChat() };
  }
  function currentChat(userId) {
    const c = q('SELECT * FROM chats WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1').get(userId);
    return c ? { id: c.id, title: c.title, state: JSON.parse(c.state) } : newChat(userId);
  }
  function saveChat(userId, chatId, state) {
    q('UPDATE chats SET state = ?, title = COALESCE(title, ?), updated_at = ? WHERE id = ? AND user_id = ?').run(
      JSON.stringify(state),
      state.userTexts[0]?.slice(0, 60) ?? null,
      now(),
      chatId,
      userId,
    );
  }
  // "New chat": keeps the old one in history; does not pile up empty chats.
  function startChat(userId) {
    const cur = currentChat(userId);
    return cur.state.userTexts.length ? newChat(userId) : cur;
  }
  function openChat(userId, chatId) {
    if (!q('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(now(), Number(chatId), userId).changes)
      throw new AppError('not_found', 'no such chat');
    return currentChat(userId);
  }
  const listChats = (userId) =>
    q(
      'SELECT id, title, updated_at FROM chats WHERE user_id = ? AND title IS NOT NULL ORDER BY updated_at DESC LIMIT 30',
    )
      .all(userId)
      .map((c) => ({ id: c.id, title: c.title, updated_at: new Date(c.updated_at).toISOString() }));
  // What the user asked for in their other recent chats, newest first: Genie's memory across chats.
  const earlierRequests = (userId, exceptChatId) =>
    q('SELECT state, updated_at FROM chats WHERE user_id = ? AND id != ? ORDER BY updated_at DESC LIMIT 5')
      .all(userId, exceptChatId)
      .flatMap((c) =>
        JSON.parse(c.state)
          .userTexts.slice()
          .reverse()
          .map((text) => ({ text, at: new Date(c.updated_at).toISOString().slice(0, 10) })),
      );

  // Simulator: one sim minute = simSecondsPerMinute real seconds.
  // ACCEPTED after 1 min, PREPARING after 2, OUT_FOR_DELIVERY when food is ready, DELIVERED at the ETA.
  function tick() {
    for (const o of q(`SELECT o.*, (SELECT MAX(d.prep_minutes) FROM json_each(o.items) j JOIN dishes d ON d.id = json_extract(j.value, '$.dish_id')) prep
                       FROM orders o WHERE status NOT IN ('DELIVERED','CANCELLED')`).all()) {
      const m = (now() - o.created_at) / 1000 / simSecondsPerMinute;
      const target =
        m >= o.eta_minutes
          ? 'DELIVERED'
          : m >= 2 + o.prep
            ? 'OUT_FOR_DELIVERY'
            : m >= 2
              ? 'PREPARING'
              : m >= 1
                ? 'ACCEPTED'
                : 'PLACED';
      if (STATUSES.indexOf(target) > STATUSES.indexOf(o.status))
        setStatus(o.id, STATUSES[STATUSES.indexOf(o.status) + 1], o.user_id);
    }
  }
  const startSimulator = (ms = 1000) => setInterval(tick, ms).unref();

  return {
    events,
    CITIES,
    getUser,
    publicUser,
    createUser,
    login,
    issueToken,
    userForToken,
    revokeToken,
    revokeAllTokens,
    updateProfile,
    restrictProfile,
    getProfile,
    searchRestaurants,
    getMenu,
    viewCart,
    addToCart,
    updateCartItem,
    clearCart,
    previewOrder,
    placeOrder,
    getOrder,
    listOrders,
    orderSummary,
    aiUsage,
    recordAiCall,
    isEvalUser,
    isDemoUser,
    seedDemoAccounts,
    cancelOrder,
    tick,
    startSimulator,
    currentChat,
    saveChat,
    startChat,
    openChat,
    listChats,
    earlierRequests,
    MENU_WORDS,
  };
}
