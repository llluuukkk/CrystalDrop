// Cfcbell's Gates (spinner): the server plays the whole round (tumbles, shards, Storm Spins) with the shared provably-fair seeds,
// takes the cost out of the playing balance and pays the win back in one step. The page only animates what the server returns.
'use strict';
const E = require('./gates_engine.js');
const LEVELS = [0.01, 0.02, 0.05, 0.10, 0.20, 0.40, 0.60, 0.80, 1, 1.5, 2, 3, 4, 5, 8, 10, 15, 20, 25, 50, 100];
const MAXPAY_C = 50000 * 100;

module.exports = function init({ db, authUser, send, readBody, PLAY, cfg }) {
  const { tx, spend, earn, toC, W } = PLAY.kit;
  const crypto = require('crypto');
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const PFX = '/spinners/cfcbells-gates';
  const busy = new Set();   // one round at a time per player

  function play(u, b) {
    const stake = +b.stake, buy = !!b.buy, ante = !!b.ante && !buy;
    if (!LEVELS.some(l => Math.abs(l - stake) < 1e-9)) { const e = new Error('Invalid amount'); e.status = 400; throw e; }
    return tx(() => {
      const f = PLAY.fairGet(u.id), n = f.n + 1, rng = E.makeFairRng(f.ss, f.cs, n);
      const cost = buy ? E.BUY_COST : (ante ? E.ANTE_COST : 1), cost_c = Math.round(stake * cost * 100);
      try { spend(u.id, cost_c); } catch (e) { if (e && e.user) { const x = new Error('Not enough CR'); x.status = 402; throw x; } throw e; }
      const after = W(u.id).pool_c;
      const r = E.playRound(rng, { ante, buy });
      const pay_c = Math.min(MAXPAY_C, Math.max(0, Math.round(r.totalX * stake * 100 + 1e-9)));
      earn(u.id, pay_c);
      db.prepare('UPDATE fair SET n=? WHERE user_id=?').run(n, u.id);
      const fair = { n, cs: f.cs, sh: sha(f.ss) };
      PLAY.kit.logRound(u, "Cfcbell's Gates", cost_c, pay_c, fair, (buy ? 'Bought Storm Spins' : r.freeSpins.length ? 'Storm Spins' : pay_c > 0 ? 'Win' : 'No win'));
      return { ...r, stake, cost_c, payout: pay_c / 100, balanceAfterStake: after / 100, balance: W(u.id).pool_c / 100, fair };
    });
  }

  // demo: pretend CR kept in memory per browser; nothing touches real wallets or history
  const demo = new Map(), hits = new Map(), r2 = x => Math.round(x * 100) / 100;
  const slow = req => { const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now(); let b = hits.get(ip); if (!b || now - b.t > 1000) { b = { t: now, n: 0 }; hits.set(ip, b); } if (hits.size > 5000) hits.clear(); return ++b.n > 15; };
  setInterval(() => { const cut = Date.now() - 2 * 3600e3; for (const [k, v] of demo) if (v.ts < cut) demo.delete(k); }, 600e3).unref();
  function demoPlay(d, b) {
    const stake = +b.stake, buy = !!b.buy, ante = !!b.ante && !buy;
    if (!LEVELS.some(l => Math.abs(l - stake) < 1e-9)) { const e = new Error('Invalid amount'); e.status = 400; throw e; }
    const cost = buy ? E.BUY_COST : (ante ? E.ANTE_COST : 1), cost_c = Math.round(stake * cost * 100);
    if (d.bal < 1) d.bal = 1000;
    if (Math.round(d.bal * 100) < cost_c) { const e = new Error('Not enough CR'); e.status = 402; throw e; }
    d.bal = r2(d.bal - cost_c / 100); const after = d.bal;
    const r = E.playRound(E.makeFairRng(crypto.randomBytes(16).toString('hex'), 'demo', ++d.n), { ante, buy });
    const pay_c = Math.min(MAXPAY_C, Math.max(0, Math.round(r.totalX * stake * 100 + 1e-9)));
    d.bal = r2(d.bal + pay_c / 100);
    return { ...r, stake, cost_c, payout: pay_c / 100, balanceAfterStake: after, balance: d.bal };
  }
  async function demoRoute(req, sub, res) {
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Human, X-Demo-Id');
    if (slow(req)) return send(res, 429, { error: 'Slow down' }), true;
    if (req.method === 'GET' && sub === '/config') return send(res, 200, { levels: LEVELS, buyCost: E.BUY_COST, anteCost: E.ANTE_COST, maxPayout: MAXPAY_C / 100 }), true;
    const id = String(req.headers['x-demo-id'] || ''); if (!/^[\w-]{8,48}$/.test(id)) return send(res, 401, { error: 'Demo session missing' }), true;
    let d = demo.get(id); if (!d) { if (demo.size >= 5000) demo.delete(demo.keys().next().value); d = { bal: 1000, n: 0, ts: 0 }; demo.set(id, d); } d.ts = Date.now();
    if (req.method === 'GET' && sub === '/balance') return send(res, 200, { balance: d.bal }), true;
    if (req.method === 'POST' && sub === '/play') { let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) {} return send(res, 200, demoPlay(d, b)), true; }
    return send(res, 404, { error: 'Not found' }), true;
  }

  async function route(req, res, url) {
    if (process.env.GATES === 'off') return false;
    const p = url.pathname;
    if (p === PFX + '-demo' || p.startsWith(PFX + '-demo/')) { try { return await demoRoute(req, p.slice(PFX.length + 5) || '/', res); } catch (e) { if (e.status) return send(res, e.status, { error: e.message }), true; console.error('gates demo', e); return send(res, 500, { error: 'Server error' }), true; } }
    if (p !== PFX && !p.startsWith(PFX + '/')) return false;
    const sub = p.slice(PFX.length) || '/';
    try {
      if (req.method === 'GET' && sub === '/config') return send(res, 200, { levels: LEVELS, buyCost: E.BUY_COST, anteCost: E.ANTE_COST, maxPayout: MAXPAY_C / 100 }), true;
      const u = authUser(req);
      if (!u) return send(res, 401, { error: 'Log in to play' }), true;
      if (req.method === 'GET' && sub === '/balance') return send(res, 200, { balance: W(u.id).pool_c / 100 }), true;
      if (req.method === 'POST' && sub === '/play') {
        let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) {}
        if (busy.has(u.id)) return send(res, 429, { error: 'Round in progress' }), true;
        busy.add(u.id);
        try { return send(res, 200, play(u, b)), true; } finally { busy.delete(u.id); }
      }
      return send(res, 404, { error: 'Not found' }), true;
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message }), true;
      console.error('gates', e); return send(res, 500, { error: 'Server error' }), true;
    }
  }
  return { route };
};
