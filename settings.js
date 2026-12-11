module.exports = function (app, pool, auth, ah) {
  pool.query(`
    ALTER TABLE businesses ADD COLUMN IF NOT EXISTS address text;
    ALTER TABLE businesses ADD COLUMN IF NOT EXISTS phone text;
  `)
    .then(() => console.log('settings ready'))
    .catch((e) => console.error('settings setup failed:', e.message));

  app.get('/api/business', auth, ah(async (req, res) => {
    const r = await pool.query('SELECT name, address, phone FROM businesses WHERE id = $1', [req.user.businessId]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Business not found' });
    res.json(r.rows[0]);
  }));

  app.put('/api/business', auth, ah(async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const address = String(req.body.address || '').trim().slice(0, 200);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    if (!name) return res.status(400).json({ error: 'Business name is required' });
    const r = await pool.query(
      'UPDATE businesses SET name = $1, address = $2, phone = $3 WHERE id = $4 RETURNING name, address, phone',
      [name, address, phone, req.user.businessId]
    );
    res.json(r.rows[0]);
  }));
};