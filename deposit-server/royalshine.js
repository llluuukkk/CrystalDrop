// Royal Shine (spinner) wired into the CrystalDrop wallet: stakes come out of the playing balance (pool),
// wins go back in, the 1x wager lock / total wagered / rakeback work exactly like the other games.
'use strict';
const crypto = require('crypto');
const { createRoyalShine } = require('./royalshine/index.js');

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
  async function route(req, res, url) {
    if (process.env.ROYAL_SHINE === 'off') return false;
    const p = url.pathname;
    if (p !== PFX && !p.startsWith(PFX + '/')) return false;
    res.setHeader('Access-Control-Allow-Origin', cfg.allowOrigin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Human');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    req.url = (p.slice(PFX.length) || '/') + url.search;
    await RS.handler(req, res);
    return true;
  }
  return { route, RS };
};
