import { randomUUID, createHash } from 'node:crypto';
import { pool, tx, ApiError } from './db.js';

export const initCatalog = () => pool.query(`
  CREATE TABLE IF NOT EXISTS products (
    id text PRIMARY KEY, shop_id text NOT NULL, name text NOT NULL, unit text NOT NULL,
    price numeric(10,2) NOT NULL CHECK (price > 0), stock int NOT NULL CHECK (stock >= 0),
    UNIQUE (shop_id, name, unit));
  -- a cancelled order gives its stock back
  CREATE OR REPLACE FUNCTION restore_stock() RETURNS trigger AS $$
  BEGIN
    UPDATE products p SET stock = p.stock + (i->>'qty')::int
    FROM jsonb_array_elements(NEW.items) i WHERE p.id = i->>'product_id';
    RETURN NEW;
  END $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER orders_restock AFTER UPDATE ON orders FOR EACH ROW
    WHEN (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED')
    EXECUTE FUNCTION restore_stock();
`);

const str = { type: 'string', minLength: 1, maxLength: 80 };
const obj = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required });

export function registerCatalog(app, auth) {
  // add a product, or update its price and stock ("today's price")
  app.post('/api/shop/products', { preHandler: auth('restaurant'), schema: { body: obj({
    name: str, unit: str, price: { type: 'number', minimum: 1 },
    stock: { type: 'integer', minimum: 0 } }) } }, async (req) => {
    const { name, unit, price, stock } = req.body;
    const { rows: [p] } = await pool.query(
      `INSERT INTO products(id,shop_id,name,unit,price,stock) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT (shop_id,name,unit) DO UPDATE SET price=$5, stock=$6 RETURNING *`,
      [randomUUID(), req.user.sub, name.trim().toLowerCase(), unit, price, stock]);
    return p;
  });

  // nearby shops selling the product, cheapest first
  app.get('/api/search', { schema: { querystring: obj({ q: str,
    lat: { type: 'number' }, lng: { type: 'number' } }) } }, async (req) => {
    const { q, lat, lng } = req.query;
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT p.id AS product_id, p.shop_id, p.name, p.unit, p.price::float8 AS price, p.stock,
           111.32 * sqrt((u.lat-$2)^2 + ((u.lng-$3)*cos(radians($2)))^2) AS km
         FROM products p JOIN users u ON u.id = p.shop_id
         WHERE p.stock > 0 AND strpos(p.name, lower($1)) > 0) x
       WHERE km <= 5 ORDER BY price, km LIMIT 30`, [q, lat, lng]);
    return { results: rows };
  });

  app.post('/api/shop-orders', { preHandler: auth('customer'), schema: {
    headers: obj({ 'idempotency-key': str }),
    body: obj({ shop_id: str, items: { type: 'array', minItems: 1, maxItems: 30,
      items: obj({ product_id: str, qty: { type: 'integer', minimum: 1, maximum: 50 } }) } }),
  } }, async (req, reply) => {
    const { shop_id } = req.body;
    // fixed order of row locks avoids deadlocks between two carts
    const items = [...req.body.items].sort((a, b) => a.product_id.localeCompare(b.product_id));
    if (new Set(items.map((i) => i.product_id)).size !== items.length)
      throw new ApiError(400, 'DUPLICATE_ITEM', 'List each product once');
    const key = req.headers['idempotency-key'];
    const hash = createHash('sha256').update(req.raw.text).digest('hex');

    const { order, created } = await tx(async (c) => {
      const made = await c.query(
        `INSERT INTO orders(id,customer_id,restaurant_id,total,items,idem_key,body_hash)
         VALUES($1,$2,$3,0,'[]',$4,$5) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING id`,
        [randomUUID(), req.user.sub, shop_id, key, hash]);
      if (!made.rowCount) {
        const { rows: [old] } = await c.query(
          'SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.sub, key]);
        if (old.body_hash !== hash)
          throw new ApiError(422, 'IDEMPOTENCY_MISMATCH', 'Key was used with a different body');
        return { order: old, created: false };
      }
      const lines = [];
      for (const i of items) {
        // price comes from the database, never from the app
        const { rows: [p] } = await c.query(
          `UPDATE products SET stock = stock - $1 WHERE id=$2 AND shop_id=$3 AND stock >= $1
           RETURNING name, unit, price::float8 AS price`, [i.qty, i.product_id, shop_id]);
        if (!p) throw new ApiError(409, 'OUT_OF_STOCK', 'Product unavailable in this quantity');
        lines.push({ ...i, ...p });
      }
      const total = Math.round(lines.reduce((s, l) => s + l.qty * l.price, 0) * 100) / 100;
      const { rows: [o] } = await c.query(
        'UPDATE orders SET total=$1, items=$2 WHERE id=$3 RETURNING *',
        [total, JSON.stringify(lines), made.rows[0].id]);
      return { order: o, created: true };
    });
    reply.code(created ? 201 : 200);
    return { id: order.id, status: order.status, total: Number(order.total), items: order.items };
  });
}