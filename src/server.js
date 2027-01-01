import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { pool, redis, tx, lockOrder, release, publish, migrate, ApiError } from './db.js';
import { enqueue, accept, saveLocation, startWorker } from './dispatch.js';
import { initSupport, registerSupport } from './support.js';
import { initAuth, registerAuth } from './auth.js';
import { registerExtras } from './extras.js';
import { initCatalog, registerCatalog } from './catalog.js';

if (!process.env.JWT_SECRET) throw new Error('Set JWT_SECRET');
const app = Fastify({ logger: true });
await app.register(jwt, { secret: process.env.JWT_SECRET });
await app.register(swagger, { openapi: { info: { title: 'Tomato', version: '1.0.0' } } });
await app.register(swaggerUi, { routePrefix: '/docs' });

app.setErrorHandler((e, req, reply) => {
  const status = e.statusCode ?? 500;
  if (status >= 500) req.log.error(e);
  reply.code(status).send({ error: {
    code: e.validation ? 'VALIDATION_ERROR' : status >= 500 ? 'INTERNAL' : e.code,
    message: status >= 500 ? 'Internal error' : e.message,
  } });
});

// keep the raw body for webhook signature checks
app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  req.raw.text = body;
  try { done(null, body ? JSON.parse(body) : {}); }
  catch { done(new ApiError(400, 'BAD_JSON', 'Invalid JSON')); }
});

const auth = (...roles) => async (req) => {
  try { await req.jwtVerify(); }
  catch { throw new ApiError(401, 'UNAUTHORIZED', 'Invalid token'); }
  if (!roles.includes(req.user.role)) throw new ApiError(403, 'FORBIDDEN', 'Not allowed');
};
const own = (req) => {
  if (req.params.id !== req.user.sub) throw new ApiError(403, 'FORBIDDEN', 'Not your account');
};
const obj = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required });
const view = (o) => ({ id: o.id, status: o.status, total: Number(o.total),
  rider_id: o.rider_id, paid: o.paid });

async function readOrder(id, user) {
  const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  if (!o) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  if (user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.sub))
    throw new ApiError(403, 'FORBIDDEN', 'Not your order');
  return o;
}

if (process.env.ENABLE_EVAL === 'true') {
  app.post('/api/eval/actors', async (req) => {
    const b = req.body;
    const make = async (role, n = 0) => {
      const list = [];
      for (let i = 0; i < n; i++) {
        const id = randomUUID();
        const lat = b.near.lat + (Math.random() - 0.5) * 0.02;
        const lng = b.near.lng + (Math.random() - 0.5) * 0.02;
        const capacity = role === 'rider' ? b.rider_capacity ?? 2 : 0;
        await pool.query('INSERT INTO users(id,role,lat,lng,capacity) VALUES($1,$2,$3,$4,$5)',
          [id, role, lat, lng, capacity]);
        if (role === 'rider') await saveLocation(id, lat, lng);
        list.push({ id, token: app.jwt.sign({ sub: id, role }, { expiresIn: '7d' }),
          ...(role === 'rider' && { capacity }) });
      }
      return list;
    };
    return { riders: await make('rider', b.riders),
      restaurants: await make('restaurant', b.restaurants),
      customers: await make('customer', b.customers) };
  });
}

app.post('/api/orders', {
  preHandler: auth('customer'),
  schema: {
    headers: obj({ 'idempotency-key': { type: 'string', minLength: 1 } }),
    body: obj({ restaurant_id: { type: 'string' }, items: { type: 'array', minItems: 1,
      items: obj({ name: { type: 'string' }, qty: { type: 'integer', minimum: 1 },
        price: { type: 'number', minimum: 0 } }) } }),
  },
}, async (req, reply) => {
  const { restaurant_id, items } = req.body;
  const r = await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='restaurant'", [restaurant_id]);
  if (!r.rowCount) throw new ApiError(400, 'BAD_RESTAURANT', 'Unknown restaurant');
  const key = req.headers['idempotency-key'];
  const hash = createHash('sha256').update(req.raw.text).digest('hex');
  const total = items.reduce((sum, i) => sum + i.qty * i.price, 0);
  const made = await pool.query(
    `INSERT INTO orders(id,customer_id,restaurant_id,total,items,idem_key,body_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING *`,
    [randomUUID(), req.user.sub, restaurant_id, total, JSON.stringify(items), key, hash]);
  if (made.rowCount) return reply.code(201).send(view(made.rows[0]));
  const { rows: [old] } = await pool.query(
    'SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.sub, key]);
  if (old.body_hash !== hash)
    throw new ApiError(422, 'IDEMPOTENCY_MISMATCH', 'Key was used with a different body');
  return view(old);
});

// target status -> [legal current statuses, roles]
const moves = {
  ACCEPTED: [['PLACED'], ['restaurant']],
  READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']],
  DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED', 'READY'], ['customer', 'restaurant']],
};

app.post('/api/orders/:id/status', {
  preHandler: auth('customer', 'restaurant', 'rider', 'admin'),
  schema: { body: obj({ status: { type: 'string', enum: Object.keys(moves) } }) },
}, async (req) => {
  const { status } = req.body;
  const { sub, role } = req.user;
  const order = await tx(async (c) => {
    const o = await lockOrder(c, req.params.id);
    const [from, roles] = moves[status];
    const owner = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id }[role];
    if (role !== 'admin' && (!roles.includes(role) || owner !== sub))
      throw new ApiError(403, 'FORBIDDEN', 'Not allowed');
    if (!from.includes(o.status) || (role === 'customer' && o.status === 'READY'))
      throw new ApiError(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${status}`);
    if (status === 'ACCEPTED' && !o.paid)
      throw new ApiError(409, 'PAYMENT_REQUIRED', 'Order is not paid');
    if (status === 'PICKED_UP' && !o.rider_id)
      throw new ApiError(409, 'NO_RIDER', 'No rider assigned');
    if (status === 'CANCELLED') {
      const x = await c.query(
        "UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id",
        [o.id]);
      for (const row of x.rows) await release(c, row.rider_id);
    }
    if (o.rider_id && ['CANCELLED', 'DELIVERED'].includes(status)) await release(c, o.rider_id);
    const u = await c.query('UPDATE orders SET status=$1 WHERE id=$2 RETURNING *', [status, o.id]);
    return u.rows[0];
  });
  if (status === 'READY') await enqueue(order.id);
  await publish(order.id);
  return view(order);
});

app.post('/api/riders/:id/location', {
  preHandler: auth('rider'),
  schema: { body: obj({ lat: { type: 'number', minimum: -85, maximum: 85 },
    lng: { type: 'number', minimum: -180, maximum: 180 } }) },
}, async (req) => {
  own(req);
  await saveLocation(req.user.sub, req.body.lat, req.body.lng);
  return { ok: true };
});

app.get('/api/riders/:id/offers', { preHandler: auth('rider') }, async (req) => {
  own(req);
  const { rows } = await pool.query(
    "SELECT id AS offer_id, order_id FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > now()",
    [req.user.sub]);
  return { offers: rows };
});

app.post('/api/riders/:id/offers/:offerId/accept', { preHandler: auth('rider') }, async (req) => {
  own(req);
  return accept(req.params.offerId, req.user.sub);
});

const anyone = auth('customer', 'restaurant', 'rider', 'admin');
app.get('/api/orders/:id', { preHandler: anyone }, async (req) =>
  view(await readOrder(req.params.id, req.user)));

const km = (a, b) => {
  const rad = Math.PI / 180;
  return Math.hypot((b.lat - a.lat) * rad,
    (b.lng - a.lng) * rad * Math.cos(a.lat * rad)) * 6371;
};

async function snapshot(id, user) {
  const o = await readOrder(id, user);
  let rider = null, eta_seconds = null;
  if (o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const [p] = await redis.geopos('riders', o.rider_id);
    if (p) {
      rider = { lng: Number(p[0]), lat: Number(p[1]) };
      const { rows } = await pool.query('SELECT id,lat,lng FROM users WHERE id = ANY($1)',
        [[o.restaurant_id, o.customer_id]]);
      const at = (x) => rows.find((u) => u.id === x);
      const home = at(o.customer_id), shop = at(o.restaurant_id);
      const dist = o.status === 'PICKED_UP' ? km(rider, home) : km(rider, shop) + km(shop, home);
      eta_seconds = Math.round((dist / 18) * 3600); // assumes 18 km/h
    }
  }
  return { ...view(o), rider, eta_seconds };
}

app.get('/api/orders/:id/track', { preHandler: anyone }, async (req, reply) => {
  const { id } = req.params;
  await readOrder(id, req.user);
  reply.hijack();
  reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const sub = redis.duplicate();
  const send = async () => {
    try { reply.raw.write(`data: ${JSON.stringify(await snapshot(id, req.user))}\n\n`); }
    catch (e) { req.log.warn(e); }
  };
  const timer = setInterval(send, 3000); // location updates
  reply.raw.on('close', () => { clearInterval(timer); sub.disconnect(); });
  sub.on('message', send); // immediate status updates
  await sub.subscribe(`order:${id}`);
  await send();
});

app.post('/api/payments/webhook', async (req) => {
  const sig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers['x-signature'] ?? '');
  const secret = process.env.WEBHOOK_SECRET;
  const good = sig && secret && Math.abs(Date.now() / 1000 - Number(sig[1])) <= 300 &&
    timingSafeEqual(Buffer.from(sig[2], 'hex'),
      createHmac('sha256', secret).update(`${sig[1]}.${req.raw.text}`).digest());
  if (!good) throw new ApiError(401, 'BAD_SIGNATURE', 'Invalid signature');
  const { id, type, data } = req.body;
  if (!id || type !== 'payment.succeeded' || !data?.order_id)
    throw new ApiError(400, 'BAD_EVENT', 'Unsupported event');
  await tx(async (c) => {
    const fresh = await c.query(
      'INSERT INTO payment_events(id) VALUES($1) ON CONFLICT DO NOTHING', [id]);
    if (!fresh.rowCount) return; // replay: acknowledged, no effect
    const o = await lockOrder(c, data.order_id);
    if (Math.abs(Number(o.total) - data.amount) > 0.001)
      throw new ApiError(400, 'AMOUNT_MISMATCH', 'Wrong amount');
    await c.query('UPDATE orders SET paid=true WHERE id=$1', [o.id]);
  });
  await publish(data.order_id);
  return { ok: true };
});

await migrate();
await initSupport();
registerSupport(app, auth);
await initAuth();
registerAuth(app);
registerExtras(app);
await initCatalog();
registerCatalog(app, auth);
await startWorker();
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });