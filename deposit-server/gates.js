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

  async function route(req, res, url) {
    if (process.env.GATES === 'off') return false;
    const p = url.pathname;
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
