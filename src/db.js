// SQLite via Node's built-in node:sqlite (no native deps). Seeds from data/*.json on first boot.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const DATA = new URL('../data/', import.meta.url);

export function openDb(path = process.env.DB_PATH || 'twiggy.db') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, name TEXT,
      diet TEXT NOT NULL DEFAULT 'veg' CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
      allergens TEXT NOT NULL DEFAULT '[]', budget INTEGER NOT NULL DEFAULT 500,
      city TEXT NOT NULL, address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY, name TEXT, city TEXT, cuisine TEXT, description TEXT, lat REAL, lng REAL,
      rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER);
    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY, restaurant_id TEXT REFERENCES restaurants(id), name TEXT, veg_type TEXT,
      jain_friendly INTEGER, spice_level INTEGER, allergens TEXT, price INTEGER, prep_minutes INTEGER, rating REAL);
    CREATE INDEX IF NOT EXISTS dishes_rest ON dishes(restaurant_id);
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL REFERENCES dishes(id), qty INTEGER NOT NULL CHECK (qty BETWEEN 1 AND 50),
      PRIMARY KEY (user_id, dish_id));
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      snapshot TEXT NOT NULL, cart_hash TEXT NOT NULL, total INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL, items TEXT NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL,
      status TEXT NOT NULL, eta_minutes INTEGER NOT NULL, confirmation_id TEXT UNIQUE NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_usage (
      day TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      calls INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, user_id));
    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chats_user ON chats(user_id, updated_at);
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id);
    CREATE TABLE IF NOT EXISTS order_events (
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, status TEXT NOT NULL, at INTEGER NOT NULL);
  `);
  if (db.prepare('SELECT COUNT(*) n FROM restaurants').get().n === 0) seed(db);
  return db;
}

function seed(db) {
  const rs = JSON.parse(readFileSync(new URL('restaurants.json', DATA)));
  const ds = JSON.parse(readFileSync(new URL('dishes.json', DATA)));
  const r = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const d = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const x of rs)
    r.run(
      x.id,
      x.name,
      x.city,
      x.cuisine,
      x.description,
      x.lat,
      x.lng,
      x.rating,
      x.open_hours,
      x.is_open ? 1 : 0,
      x.price_band,
    );
  for (const x of ds)
    d.run(
      x.id,
      x.restaurant_id,
      x.name,
      x.veg_type,
      x.jain_friendly ? 1 : 0,
      x.spice_level,
      JSON.stringify(x.allergens),
      x.price,
      x.prep_minutes,
      x.rating,
    );
  db.exec('COMMIT');
}
