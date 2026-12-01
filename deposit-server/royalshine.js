// Royal Shine (spinner) wired into the CrystalDrop wallet: stakes come out of the playing balance (pool),
// wins go back in, the 1x wager lock / total wagered / rakeback work exactly like the other games.
'use strict';
const crypto = require('crypto');
const { createRoyalShine } = require('./royalshine_game.js');

module.exports = function init({ db, authUser, PLAY, cfg }) {
  const { tx, spend, earn, toC, W } = PLAY.kit;
  db.exec(`CREATE TABLE IF NOT EXISTS rs_jackpots (id INTEGER PRIMARY KEY CHECK (id = 1), pools TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rs_user (user_id TEXT PRIMARY KEY, state TEXT NOT NULL);`);
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const nameOf = uid => (db.prepare('SELECT id, name FROM users WHERE id=?').get(uid) || { id: uid, name: 'Player' });
  const stateOf = uid => { const r = db.prepare('SELECT state FROM rs_user WHERE user_id=?').get(uid); return r ? JSON.parse(r.state) : null; };

  const adapter = {
    async getUserId(req) { const u = authUser(req); return u ? String(u.id) : null; },
    async getBalance(uid) { return W(uid).pool_c / 100; },
    async debit(uid, amount) {
      const c = toC(amount);
      try { tx(() => spend(uid, c)); }
      catch (e) { if (e && e.user) { const x = new Error('Not enough CR'); x.code = 'INSUFFICIENT_FUNDS'; throw x; } throw e; }
    },
    async credit(uid, amount) { const c = toC(amount); if (c > 0) tx(() => earn(uid, c)); },
    async loadJackpots() { const r = db.prepare('SELECT pools FROM rs_jackpots WHERE id=1').get(); return r ? JSON.parse(r.pools) : null; },
    async saveJackpots(pools) { db.prepare('INSERT INTO rs_jackpots (id, pools) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET pools=excluded.pools').run(JSON.stringify(pools)); },
    async loadUserState(uid) { return stateOf(uid); },
    async saveUserState(uid, st) { db.prepare('INSERT INTO rs_user (user_id, state) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state').run(uid, JSON.stringify(st)); },
    async publicName(uid) { const n = String(nameOf(uid).name || 'Player'); return n.slice(0, 3) + '***'; },
    log(uid, e) {
      try {
        const u = nameOf(uid), st = stateOf(uid) || {}, fair = { n: e.nonce, cs: st.clientSeed || '', sh: st.serverSeed ? sha(st.serverSeed) : '' };
        if (e.type === 'spin') PLAY.kit.logRound(u, 'Royal Shine', toC(e.stake), toC(e.win), fair, e.jackpot ? e.jackpot + ' jackpot' : (e.win > 0 ? 'Win' : 'No win'));
        else if (e.type === 'double') {   // risking an unpaid win is not a new wager: logged for the history only
          const stake_c = toC(e.amount), pay = e.won ? stake_c * 2 : 0;
          db.prepare('INSERT INTO rounds (user_id,name,game,stake_c,payout_c,mult,n,cs,sh,label,ts) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(u.id, u.name, 'Royal Shine', 0, pay, 0, fair.n, fair.cs, fair.sh, 'Double-up ' + (e.won ? 'won' : 'lost'), Date.now());
        }
      } catch (err) { console.error('royal-shine log', err); }
    },
  };
  const RS = createRoyalShine({ adapter });
  const PFX = '/spinners/royal-shine';

  // ---- demo mode: the same game on pretend CR. Nothing touches real wallets, ledgers or the real jackpots. ----
  const demo = new Map(), DEMO_START = 1000;
  let demoPools = null;
  const r2 = x => Math.round(x * 100) / 100;
  const demoOf = req => { const id = String(req.headers['x-demo-id'] || ''); if (!/^[\w-]{8,48}$/.test(id)) return null;
    let d = demo.get(id); if (!d) { if (demo.size >= 5000) demo.delete(demo.keys().next().value); d = { bal: DEMO_START, state: null, ts: 0 }; demo.set(id, d); } d.ts = Date.now(); return { id: 'd:' + id, d }; };
  const dget = uid => demo.get(uid.slice(2));
  const demoAdapter = {
    async getUserId(req) { const x = demoOf(req); return x ? x.id : null; },
    async getBalance(uid) { return dget(uid).bal; },
    async debit(uid, amount) { const d = dget(uid); if (d.bal < 1) d.bal = DEMO_START;   // pretend CR: topped up when it runs out
      if (d.bal + 1e-9 < amount) { const x = new Error('Not enough CR'); x.code = 'INSUFFICIENT_FUNDS'; throw x; } d.bal = r2(d.bal - amount); },
    async credit(uid, amount) { const d = dget(uid); d.bal = r2(d.bal + amount); },
    async loadJackpots() { return demoPools; }, async saveJackpots(p) { demoPools = p.slice(); },
    async loadUserState(uid) { return dget(uid).state ? JSON.parse(dget(uid).state) : null; }, async saveUserState(uid, st) { dget(uid).state = JSON.stringify(st); },
    async publicName() { return null; }, log() {},
  };
  const RSD = createRoyalShine({ adapter: demoAdapter });
  setInterval(() => { const cut = Date.now() - 2 * 3600e3; for (const [k, v] of demo) if (v.ts < cut) demo.delete(k); }, 600e3).unref();
  const hits = new Map();
  const slow = req => { const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now(); let b = hits.get(ip); if (!b || now - b.t > 1000) { b = { t: now, n: 0 }; hits.set(ip, b); } if (hits.size > 5000) hits.clear(); return ++b.n > 15; };
  const PFXD = '/spinners/royal-shine-demo';
  async function route(req, res, url) {
    if (process.env.ROYAL_SHINE === 'off') return false;
    const p = url.pathname;
    if (p === PFXD || p.startsWith(PFXD + '/')) {
      res.setHeader('Access-Control-Allow-Origin', cfg.allowOrigin); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Human, X-Demo-Id'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      if (slow(req)) { res.statusCode = 429; res.setHeader('Content-Type', 'application/json'); res.end('{"error":"Slow down"}'); return true; }
      req.url = (p.slice(PFXD.length) || '/') + url.search; await RSD.handler(req, res); return true;
    }
    if (p !== PFX && !p.startsWith(PFX + '/')) return false;
    res.setHeader('Access-Control-Allow-Origin', cfg.allowOrigin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Human, X-Demo-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    req.url = (p.slice(PFX.length) || '/') + url.search;
    await RS.handler(req, res);
    return true;
  }
  return { route, RS };
};
