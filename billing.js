module.exports = function (app, pool, auth, ah) {
  pool.query(`
    ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz DEFAULT (now() + interval '7 days');
    ALTER TABLE businesses ALTER COLUMN trial_ends_at SET DEFAULT (now() + interval '7 days');
    ALTER TABLE businesses ADD COLUMN IF NOT EXISTS paid_until timestamptz;
    UPDATE businesses SET trial_ends_at = now() + interval '7 days' WHERE trial_ends_at IS NULL;
  `).then(() => console.log('billing ready')).catch((e) => console.error('billing setup', e.message));

  app.get('/api/billing', auth, ah(async (req, res) => {
    const bid = (req.user || req.auth || {}).businessId;
    const r = await pool.query('SELECT trial_ends_at, paid_until FROM businesses WHERE id = $1', [bid]);
    const b = r.rows[0] || {};
    const now = Date.now();
    const paid = b.paid_until && new Date(b.paid_until).getTime() > now;
    const trial = b.trial_ends_at && new Date(b.trial_ends_at).getTime() > now;
    const end = paid ? b.paid_until : b.trial_ends_at;
    const days = end ? Math.max(0, Math.ceil((new Date(end).getTime() - now) / 86400000)) : 0;
    res.json({
      status: paid ? 'paid' : trial ? 'trial' : 'expired',
      days_left: days,
      trial_ends_at: b.trial_ends_at,
      paid_until: b.paid_until,
    });
  }));
};
module.exports.guard = (pool) => async (req, res, next) => {
  try {
    const bid = (req.user || req.auth || {}).businessId;
    const r = await pool.query('SELECT trial_ends_at, paid_until FROM businesses WHERE id = $1', [bid]);
    const b = r.rows[0] || {};
    const now = Date.now();
    const paid = b.paid_until && new Date(b.paid_until).getTime() > now;
    const trial = b.trial_ends_at && new Date(b.trial_ends_at).getTime() > now;
    if (!paid && !trial) {
      return res.status(402).json({ error: 'Your trial has ended. Pay \u20A63,000 in Settings to continue.' });
    }
  } catch (e) {}
  next();
};

module.exports.guard = (pool) => async (req, res, next) => {
  try {
    const bid = (req.user || req.auth || {}).businessId;
    const r = await pool.query('SELECT trial_ends_at, paid_until FROM businesses WHERE id = $1', [bid]);
    const b = r.rows[0] || {};
    const now = Date.now();
    const paid = b.paid_until && new Date(b.paid_until).getTime() > now;
    const trial = b.trial_ends_at && new Date(b.trial_ends_at).getTime() > now;
    if (!paid && !trial) {
      return res.status(402).json({ error: 'Your trial has ended. Pay \u20A63,000 in Settings to continue.' });
    }
  } catch (e) {}
  next();
};
