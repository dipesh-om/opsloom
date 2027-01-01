import { readFileSync } from 'node:fs';
import { Client } from 'pg';

// The fixture generator for the legacy-shop example: a throwaway database with a read-only account, filled with fictional rows.
// `createLegacyShop` makes it, `editLegacyShop` applies the day-two changes a delta run should find, `dropLegacyShop` removes it.
// Pass any Postgres admin url; the kit itself only ever gets the read-only url this returns.

export const CUSTOMERS = 12;
export const ORDERS = 20;
/** customers 11 and 12 have no orders, so `editLegacyShop` can delete them without leaving an orphan */
export const ORDER_CUSTOMERS = 10;

const NAME = /^[a-z][a-z0-9_]{0,40}$/;
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 5, 9, minute)).toISOString();

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

function urlFor(adminUrl: string, db: string, user?: string, password?: string): string {
  const u = new URL(adminUrl);
  u.pathname = `/${db}`;
  if (user !== undefined) {
    u.username = user;
    u.password = password ?? '';
  }
  return u.toString();
}

export interface LegacyShop {
  /** the database and account names */
  db: string;
  role: string;
  /** the url of the read-only account: the only one the kit is given */
  readerUrl: string;
  /** the url of the same database as the admin, for `editLegacyShop` and for counting */
  adminUrl: string;
}

/** `name` is used for the database and as the prefix of the read-only role; both must be lower-case snake case. */
export async function createLegacyShop(adminUrl: string, name: string, readerPassword: string): Promise<LegacyShop> {
  if (!NAME.test(name)) throw new Error('createLegacyShop: name must be lower-case letters, digits and underscores');
  const db = `legacy_${name}`;
  const role = `legacy_${name}_ro`;
  await withClient(adminUrl, async (c) => {
    await c.query(`CREATE DATABASE "${db}"`);
    await c.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${readerPassword.replace(/'/g, "''")}'`);
  });
  const own = urlFor(adminUrl, db);
  await withClient(own, async (c) => {
    await c.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    for (let i = 1; i <= CUSTOMERS; i++) {
      await c.query('INSERT INTO customers VALUES ($1, $2, $3, $4)', [i, `Customer ${i} Test`, `customer${i}@example.test`, at(i)]);
    }
    for (let i = 1; i <= ORDERS; i++) {
      const placed = at(100 + i);
      await c.query('INSERT INTO orders VALUES ($1, $2, $3, $4, $5, $6)', [i, 1 + (i % ORDER_CUSTOMERS), 1000 + i * 50, 'draft', placed, placed]);
      await c.query('INSERT INTO order_status_history VALUES ($1, $2, $3, $4)', [i, i, 'draft', placed]);
    }
    await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
  });
  return { db, role, readerUrl: urlFor(adminUrl, db, role, readerPassword), adminUrl: own };
}

/**
 * Day two in the legacy shop: customers 1 to 10 are renamed (10 edited rows), customers 11 and 12 are deleted (2 deleted rows) and orders 1
 * to 3 move from `draft` to `review` (3 moved runs, each with a new history row).
 */
export async function editLegacyShop(shop: LegacyShop): Promise<void> {
  await withClient(shop.adminUrl, async (c) => {
    await c.query(`UPDATE customers SET name = name || ' Edited', updated_at = now() WHERE id <= 10`);
    await c.query(`DELETE FROM customers WHERE id IN (11, 12)`);
    await c.query(`UPDATE orders SET status = 'review', updated_at = now() WHERE id <= 3`);
    await c.query(`INSERT INTO order_status_history SELECT ${ORDERS} + id, id, 'review', now() FROM orders WHERE id <= 3`);
  });
}

/** One more legacy change after `editLegacyShop`: customer 1 is renamed again. */
export async function touchLegacy(shop: LegacyShop): Promise<void> {
  await withClient(shop.adminUrl, async (c) => {
    await c.query(`UPDATE customers SET name = 'Customer 1 Test Again', updated_at = now() WHERE id = 1`);
  });
}

/** Counts rows of a legacy table (as the admin, for checks and assertions). */
export async function countLegacy(shop: LegacyShop, table: 'customers' | 'orders' | 'order_status_history'): Promise<number> {
  return withClient(shop.adminUrl, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n));
}

export async function dropLegacyShop(adminUrl: string, shop: LegacyShop): Promise<void> {
  await withClient(adminUrl, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${shop.db}" WITH (FORCE)`);
    await c.query(`DROP ROLE IF EXISTS "${shop.role}"`);
  });
}
