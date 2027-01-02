import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
async function call(path, token, body, headers = {}) {
  const res = await fetch(BASE + path, { method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json() };
}

test('search, last stock sold once, cancel restores it', async () => {
  const near = { lat: Math.random() * 40, lng: Math.random() * 100 };
  const { body: a } = await call('/api/eval/actors', null,
    { restaurants: 1, customers: 2, near });
  const [shop] = a.restaurants, [c1, c2] = a.customers;
  await call('/api/shop/products', shop.token, { name: 'Tomato', unit: '1 kg', price: 40, stock: 1 });
  const find = async () => (await call(`/api/search?q=toma&lat=${near.lat}&lng=${near.lng}`)).body.results;
  const [p] = await find();
  assert.equal(p.price, 40);

  const buy = (c) => call('/api/shop-orders', c.token,
    { shop_id: shop.id, items: [{ product_id: p.product_id, qty: 1 }] },
    { 'idempotency-key': crypto.randomUUID() });
  const results = await Promise.all([buy(c1), buy(c2)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await find()).length, 0);

  const won = results.findIndex((r) => r.status === 201);
  await call(`/api/orders/${results[won].body.id}/status`, [c1, c2][won].token,
    { status: 'CANCELLED' });
  assert.equal((await find())[0].stock, 1);
});