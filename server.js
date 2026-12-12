require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Idle database connection error:', err.message);
});

// ---------- helpers ----------
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function makeToken(user) {
  return jwt.sign(
    { userId: user.id, businessId: user.business_id },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );
}

// ---------- health ----------
app.get('/', (req, res) => res.json({ ok: true, app: 'laundry-api' }));

// ---------- register (creates business + first user) ----------
app.post('/api/register', async (req, res) => {
  const { businessName, phone, email, password } = req.body;
  if (!businessName || !email || !password) {
    return res.status(400).json({ error: 'Business name, email and password are required' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  const client = await pool.connect();
  try {
    const exists = await client.query('SELECT 1 FROM users WHERE email = $1', [email.toLowerCase()]);
    if (exists.rowCount) return res.status(400).json({ error: 'Email already registered' });

    await client.query('BEGIN');
    const biz = await client.query(
      'INSERT INTO businesses (name, phone) VALUES ($1, $2) RETURNING id, name',
      [businessName, phone || null]
    );
    const hash = await bcrypt.hash(password, 10);
    const u = await client.query(
      'INSERT INTO users (business_id, email, password_hash) VALUES ($1, $2, $3) RETURNING id, business_id, email',
      [biz.rows[0].id, email.toLowerCase(), hash]
    );
    await client.query('COMMIT');
    res.json({ token: makeToken(u.rows[0]), business: biz.rows[0], email: u.rows[0].email });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  } finally {
    client.release();
  }
});

// ---------- login ----------
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  try {
    const r = await pool.query(
      `SELECT u.id, u.business_id, u.email, u.password_hash, b.name AS business_name
       FROM users u JOIN businesses b ON b.id = u.business_id
       WHERE u.email = $1`,
      [email.toLowerCase()]
    );
    const user = r.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Wrong email or password' });
    }
    res.json({
      token: makeToken(user),
      business: { id: user.business_id, name: user.business_name },
      email: user.email,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ---------- who am I ----------
app.get('/api/me', auth, ah(async (req, res) => {
  const r = await pool.query(
    `SELECT u.email, b.id AS business_id, b.name AS business_name
     FROM users u JOIN businesses b ON b.id = u.business_id WHERE u.id = $1`,
    [req.user.userId]
  );
  res.json(r.rows[0]);
}));

// ---------- customers ----------
app.get('/api/customers', auth, ah(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const r = await pool.query(
    `SELECT c.id, c.name, c.phone, c.address,
            COUNT(o.id)::int AS orders,
            COALESCE(SUM(o.total), 0)::float AS total_spent,
            COALESCE(SUM(o.total - o.amount_paid), 0)::float AS owing
     FROM customers c
     LEFT JOIN orders o ON o.customer_id = c.id AND o.status <> 'cancelled'
     WHERE c.business_id = $1
       AND ($2::text = '' OR c.name ILIKE '%' || $2 || '%' OR c.phone ILIKE '%' || $2 || '%')
     GROUP BY c.id
     ORDER BY c.name
     LIMIT 50`,
    [req.user.businessId, q]
  );
  res.json(r.rows);
}));

app.post('/api/customers', auth, ah(async (req, res) => {
  const { name, phone, address } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Customer name is required' });
  const r = await pool.query(
    'INSERT INTO customers (business_id, name, phone, address) VALUES ($1, $2, $3, $4) RETURNING id, name, phone, address',
    [req.user.businessId, String(name).trim(), phone || null, address || null]
  );
  res.json(r.rows[0]);
}));

app.get('/api/customers/:id', auth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const c = await pool.query(
    'SELECT id, name, phone, address FROM customers WHERE id = $1 AND business_id = $2',
    [id, req.user.businessId]
  );
  if (!c.rowCount) return res.status(404).json({ error: 'Customer not found' });
  const orders = await pool.query(
    `SELECT id, receipt_no, total::float AS total, amount_paid::float AS amount_paid,
            (total - amount_paid)::float AS balance, status, created_at
     FROM orders WHERE customer_id = $1 AND business_id = $2
     ORDER BY created_at DESC`,
    [id, req.user.businessId]
  );
  const active = orders.rows.filter((o) => o.status !== 'cancelled');
  res.json({
    ...c.rows[0],
    orders_count: active.length,
    total_spent: active.reduce((s, o) => s + o.total, 0),
    owing: active.reduce((s, o) => s + o.balance, 0),
    orders: orders.rows,
  });
}));

// ---------- create order ----------
app.post('/api/orders', auth, guard, guard, ah(async (req, res) => {
  const businessId = req.user.businessId;
  const { customerId, customer, items, discount, amountPaid, note } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Add at least one item' });
  }
  const clean = items.map((i) => ({
    name: String(i.name || '').trim(),
    quantity: parseInt(i.quantity, 10) || 0,
    unitPrice: Number(i.unitPrice) || 0,
  }));
  if (clean.some((i) => !i.name || i.quantity < 1 || i.unitPrice < 0)) {
    return res.status(400).json({ error: 'Each item needs a name, quantity and price' });
  }

  const subtotal = clean.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
  const disc = Math.max(Number(discount) || 0, 0);
  const total = Math.max(subtotal - disc, 0);
  const paid = Math.min(Math.max(Number(amountPaid) || 0, 0), total);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // find or create the customer
    let custId = null;
    if (customerId) {
      const c = await client.query('SELECT id FROM customers WHERE id = $1 AND business_id = $2', [customerId, businessId]);
      if (!c.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Customer not found' }); }
      custId = c.rows[0].id;
    } else if (customer && customer.name && String(customer.name).trim()) {
      if (customer.phone) {
        const ex = await client.query('SELECT id FROM customers WHERE business_id = $1 AND phone = $2 LIMIT 1', [businessId, customer.phone]);
        if (ex.rowCount) custId = ex.rows[0].id;
      }
      if (!custId) {
        const n = await client.query(
          'INSERT INTO customers (business_id, name, phone) VALUES ($1, $2, $3) RETURNING id',
          [businessId, String(customer.name).trim(), customer.phone || null]
        );
        custId = n.rows[0].id;
      }
    } else {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Choose or add a customer' });
    }

    // receipt number
    const cnt = await client.query('SELECT COUNT(*)::int AS c FROM orders WHERE business_id = $1', [businessId]);
    const receiptNo = 'R-' + String(cnt.rows[0].c + 1).padStart(4, '0');

    const o = await client.query(
      `INSERT INTO orders (business_id, customer_id, receipt_no, subtotal, discount, total, amount_paid, status, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'received', $8) RETURNING id`,
      [businessId, custId, receiptNo, subtotal, disc, total, paid, note || null]
    );
    const orderId = o.rows[0].id;

    for (const i of clean) {
      await client.query(
        'INSERT INTO order_items (order_id, item_name, quantity, unit_price) VALUES ($1, $2, $3, $4)',
        [orderId, i.name, i.quantity, i.unitPrice]
      );
    }
    if (paid > 0) {
      await client.query('INSERT INTO payments (order_id, amount, method) VALUES ($1, $2, $3)', [orderId, paid, 'cash']);
    }

    await client.query('COMMIT');
    res.json({ id: orderId, receipt_no: receiptNo, subtotal, discount: disc, total, amount_paid: paid, balance: total - paid });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ---------- list / search orders ----------
app.get('/api/orders', auth, ah(async (req, res) => {
  const status = String(req.query.status || '');
  const q = String(req.query.q || '').trim();
  const owing = String(req.query.owing || '');
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  const offset = parseInt(req.query.offset, 10) || 0;

  const r = await pool.query(
    `SELECT o.id, o.receipt_no, o.total::float AS total, o.amount_paid::float AS amount_paid,
            (o.total - o.amount_paid)::float AS balance, o.status, o.created_at,
            c.id AS customer_id, c.name AS customer_name, c.phone AS customer_phone,
            (SELECT COALESCE(SUM(quantity), 0)::int FROM order_items WHERE order_id = o.id) AS item_count
     FROM orders o JOIN customers c ON c.id = o.customer_id
     WHERE o.business_id = $1
       AND ($2::text = '' OR o.status = $2)
       AND ($3::text = '' OR c.name ILIKE '%' || $3 || '%' OR c.phone ILIKE '%' || $3 || '%' OR o.receipt_no ILIKE '%' || $3 || '%')
       AND ($4::text <> '1' OR (o.total > o.amount_paid AND o.status <> 'cancelled'))
     ORDER BY o.created_at DESC
     LIMIT $5 OFFSET $6`,
    [req.user.businessId, status, q, owing, limit, offset]
  );
  res.json(r.rows);
}));

// ---------- one order (receipt) ----------
app.get('/api/orders/:id', auth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const o = await pool.query(
    `SELECT o.id, o.receipt_no, o.subtotal::float AS subtotal, o.discount::float AS discount,
            o.total::float AS total, o.amount_paid::float AS amount_paid,
            (o.total - o.amount_paid)::float AS balance, o.status, o.note, o.created_at,
            c.id AS customer_id, c.name AS customer_name, c.phone AS customer_phone,
            b.name AS business_name, b.phone AS business_phone, b.address AS business_address
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     WHERE o.id = $1 AND o.business_id = $2`,
    [id, req.user.businessId]
  );
  if (!o.rowCount) return res.status(404).json({ error: 'Order not found' });
  const items = await pool.query(
    'SELECT id, item_name, quantity, unit_price::float AS unit_price FROM order_items WHERE order_id = $1 ORDER BY id',
    [id]
  );
  const payments = await pool.query(
    'SELECT id, amount::float AS amount, method, paid_at FROM payments WHERE order_id = $1 ORDER BY paid_at',
    [id]
  );
  res.json({ ...o.rows[0], items: items.rows, payments: payments.rows });
}));

// ---------- add a payment to an order ----------
app.post('/api/orders/:id/payments', auth, guard, guard, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const amount = Number(req.body.amount);
  const method = ['cash', 'transfer', 'pos'].includes(req.body.method) ? req.body.method : 'cash';
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter an amount above 0' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const o = await client.query(
      'SELECT total, amount_paid, status FROM orders WHERE id = $1 AND business_id = $2 FOR UPDATE',
      [id, req.user.businessId]
    );
    if (!o.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }
    if (o.rows[0].status === 'cancelled') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'This order is cancelled' }); }

    const balance = Number(o.rows[0].total) - Number(o.rows[0].amount_paid);
    if (amount > balance) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Amount is more than the balance of ' + balance });
    }

    await client.query('INSERT INTO payments (order_id, amount, method) VALUES ($1, $2, $3)', [id, amount, method]);
    const u = await client.query(
      'UPDATE orders SET amount_paid = amount_paid + $1 WHERE id = $2 RETURNING total::float AS total, amount_paid::float AS amount_paid',
      [amount, id]
    );
    await client.query('COMMIT');
    const { total, amount_paid } = u.rows[0];
    res.json({ total, amount_paid, balance: total - amount_paid });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ---------- change order status ----------
app.patch('/api/orders/:id/status', auth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { status } = req.body;
  if (!['received', 'ready', 'collected', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Status must be received, ready, collected or cancelled' });
  }
  const r = await pool.query(
    'UPDATE orders SET status = $1 WHERE id = $2 AND business_id = $3 RETURNING id, receipt_no, status',
    [status, id, req.user.businessId]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'Order not found' });
  res.json(r.rows[0]);
}));

// ---------- dashboard numbers ----------
app.get('/api/dashboard', auth, ah(async (req, res) => {
  const businessId = req.user.businessId;

  const money = await pool.query(
    `SELECT
       COALESCE(SUM(p.amount) FILTER (
         WHERE (p.paid_at AT TIME ZONE 'Africa/Lagos')::date = (NOW() AT TIME ZONE 'Africa/Lagos')::date
       ), 0)::float AS income_today,
       COALESCE(SUM(p.amount) FILTER (
         WHERE date_trunc('month', p.paid_at AT TIME ZONE 'Africa/Lagos') = date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos')
       ), 0)::float AS income_month
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE o.business_id = $1`,
    [businessId]
  );

  const counts = await pool.query(
    `SELECT
       COALESCE(SUM(total - amount_paid) FILTER (WHERE status <> 'cancelled'), 0)::float AS owing,
       COUNT(*) FILTER (WHERE status = 'received')::int AS pending,
       COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
       COUNT(*) FILTER (
         WHERE date_trunc('month', created_at AT TIME ZONE 'Africa/Lagos') = date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos')
       )::int AS orders_month
     FROM orders WHERE business_id = $1`,
    [businessId]
  );

  res.json({ ...money.rows[0], ...counts.rows[0] });
}));

// ---------- error handler ----------
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

const PORT = process.env.PORT || 5000;
require('./extra')(app, pool, auth, ah);
require('./settings')(app, pool, auth, ah);
require('./stats')(app, pool, auth, ah);
require('./billing')(app, pool, auth, ah);
app.listen(PORT, () => console.log('Laundry API running on port ' + PORT));
function guard(req, res, next) {
  return require('./billing').guard(pool)(req, res, next);
}

function guard(req, res, next) {
  return require('./billing').guard(pool)(req, res, next);
}
