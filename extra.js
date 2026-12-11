const jwt = require('jsonwebtoken');

module.exports = function (app, pool, auth, ah) {
  pool.query(`
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS public_token text;
    UPDATE orders SET public_token = md5(random()::text || id::text || clock_timestamp()::text) WHERE public_token IS NULL;
    ALTER TABLE orders ALTER COLUMN public_token SET DEFAULT md5(random()::text || clock_timestamp()::text);
    CREATE UNIQUE INDEX IF NOT EXISTS orders_public_token_idx ON orders(public_token);
  `)
    .then(() => console.log('public receipts ready'))
    .catch((e) => console.error('public receipts setup failed:', e.message));

  // private: the shop gets the link token for one of its orders
  app.get('/api/orders/:id/link', auth, ah(async (req, res) => {
    const r = await pool.query(
      'SELECT public_token FROM orders WHERE id = $1 AND business_id = $2',
      [req.params.id, req.user.businessId]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Order not found' });
    res.json({ token: r.rows[0].public_token });
  }));

  // public: the customer opens the receipt (no login)
  app.get('/api/public/receipt/:token', ah(async (req, res) => {
    const t = String(req.params.token || '');
    if (t.length < 16) return res.status(404).json({ error: 'Receipt not found' });
    const r = await pool.query('SELECT id, business_id FROM orders WHERE public_token = $1', [t]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: 'Receipt not found' });

    const key = jwt.sign({ userId: 0, businessId: row.business_id }, process.env.JWT_SECRET, { expiresIn: '1m' });
    const resp = await fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/api/orders/' + row.id, {
      headers: { Authorization: 'Bearer ' + key },
    });
    if (!resp.ok) return res.status(502).json({ error: 'Could not load receipt' });
    const data = await resp.json();
    delete data.customer_phone;
    res.set('Cache-Control', 'no-store');
    res.json(data);
  }));
};