const RANGES = {
  today: ["date_trunc('day', t.n)", "date_trunc('day', t.n) + interval '1 day'"],
  week: ["date_trunc('day', t.n) - interval '6 days'", "date_trunc('day', t.n) + interval '1 day'"],
  days28: ["date_trunc('day', t.n) - interval '27 days'", "date_trunc('day', t.n) + interval '1 day'"],
  month: ["date_trunc('month', t.n)", "date_trunc('month', t.n) + interval '1 month'"],
  last_month: ["date_trunc('month', t.n) - interval '1 month'", "date_trunc('month', t.n)"],
  year: ["date_trunc('day', t.n) - interval '364 days'", "date_trunc('day', t.n) + interval '1 day'"],
};

module.exports = function (app, pool, auth, ah) {
  let payCol = 'created_at';

  pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'payments'")
    .then((r) => {
      const cols = r.rows.map((x) => x.column_name);
      payCol = ['created_at', 'paid_at', 'date'].find((c) => cols.includes(c)) || 'created_at';
      console.log('stats ready. payments date column:', payCol, '| has amount:', cols.includes('amount'));
    })
    .catch((e) => console.error('stats setup failed:', e.message));

  app.get('/api/stats', auth, ah(async (req, res) => {
    const period = String(req.query.period || 'month');
    const params = [req.user.businessId];
    let s, e;
    let from = null, to = null;

    if (period === 'custom') {
      from = String(req.query.from || '');
      to = String(req.query.to || '');
      const ok = /^\d{4}-\d{2}-\d{2}$/;
      if (!ok.test(from) || !ok.test(to) || from > to) return res.status(400).json({ error: 'Bad dates' });
      s = '$2::date::timestamp';
      e = '($3::date + 1)::timestamp';
      params.push(from, to);
    } else {
      const range = RANGES[period];
      if (!range) return res.status(400).json({ error: 'Bad period' });
      s = range[0];
      e = range[1];
    }
    const now = "(SELECT now() AT TIME ZONE 'Africa/Lagos' AS n) t";

    const inc = await pool.query(
      `SELECT COALESCE(SUM(p.amount), 0)::float8 AS income
         FROM payments p JOIN orders o ON o.id = p.order_id, ${now}
        WHERE o.business_id = $1 AND o.status <> 'cancelled'
          AND (p.${payCol} AT TIME ZONE 'Africa/Lagos') >= ${s}
          AND (p.${payCol} AT TIME ZONE 'Africa/Lagos') < ${e}`,
      params
    );
    const cnt = await pool.query(
      `SELECT COUNT(*)::int AS orders
         FROM orders o, ${now}
        WHERE o.business_id = $1 AND o.status <> 'cancelled'
          AND (o.created_at AT TIME ZONE 'Africa/Lagos') >= ${s}
          AND (o.created_at AT TIME ZONE 'Africa/Lagos') < ${e}`,
      params
    );
    res.json({ period, from, to, income: inc.rows[0].income, orders: cnt.rows[0].orders });
  }));
};