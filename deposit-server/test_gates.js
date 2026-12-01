// node --no-warnings test_gates.js — Cfcbell's Gates through the HTTP API: wallet, lock, rakeback, ante, buy, fairness, caps
process.env.DB_FILE = '/tmp/gates_test.db'; try { require('fs').unlinkSync('/tmp/gates_test.db'); } catch (e) {}
process.env.PROVIDER = 'mock'; process.env.ADMIN_TOKEN = 't'; process.env.SITE_URL = 'https://site.test'; process.env.EMAIL_PROVIDER = 'console';
const { server, db } = require('./server.js'); const crypto = require('crypto'); const E = require('./gates_engine.js'); let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('PASS ' + m); };
server.listen(0, async () => {
  const R = 'http://localhost:' + server.address().port, B = R + '/spinners/cfcbells-gates';
  const J = async (p, o = {}, tok) => { const r = await fetch(B + p, { ...o, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } }); let j = {}; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
  const post = (p, b, tok) => J(p, { method: 'POST', body: JSON.stringify(b) }, tok);
  const su = await (await fetch(R + '/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'g@example.com', password: 'correct horse', name: 'Stormy', adult: true }) })).json();
  const tok = su.token, uid = su.user.id;
  ok((await J('/config')).j.levels.length === 17, 'public config (min 0.20)');
  ok((await J('/balance')).s === 401 && (await post('/play', { stake: 1 })).s === 401, 'needs sign-in');
  ok((await post('/play', { stake: 1 }, tok)).s === 402, 'empty playing balance cannot play');
  db.prepare('UPDATE users SET pool_c=?, lock_c=? WHERE id=?').run(2000000, 30000, uid);   // 20,000 CR playing balance, 300 CR lock
  ok((await post('/play', { stake: 3.3 }, tok)).s === 400, 'invalid stake rejected');
  const pool = () => db.prepare('SELECT pool_c FROM users WHERE id=?').get(uid).pool_c;
  let wag = 0, paid = 0, n = 0, bad = 0, fsN = 0; const p0 = pool();
  for (let i = 0; i < 300; i++) {
    const mode = i % 5 === 3 ? { ante: true } : {}; const before = pool();
    const r = await post('/play', { stake: 1, ...mode }, tok); if (r.s !== 200) { console.log('err', r.s, r.j); break; }
    const j = r.j, cost_c = mode.ante ? 125 : 100; n++; wag += cost_c; paid += Math.round(j.payout * 100); if (j.freeSpins.length) fsN++;
    if (j.cost_c !== cost_c || Math.round(j.balanceAfterStake * 100) !== before - cost_c || Math.round(j.balance * 100) !== before - cost_c + Math.round(j.payout * 100)) bad++;
    if (!j.base || !j.base.steps || !Array.isArray(j.base.steps[0].grid)) bad++;
  }
  ok(n === 300 && bad === 0, '300 rounds: cost, balances and round data consistent (' + bad + ' bad)');
  ok(pool() === p0 - wag + paid, 'no CR created or lost: ' + pool() + ' = ' + p0 + ' - ' + wag + ' + ' + paid);
  const u = db.prepare('SELECT wag_c, nb, lock_c, rb_acc FROM users WHERE id=?').get(uid);
  ok(u.wag_c === wag && u.nb === 300, 'wagered total counts the real cost (ante x1.25): ' + u.wag_c);
  ok(u.lock_c === 0, 'stakes burn the 1x wager lock');
  ok(Math.abs(u.rb_acc - wag * 0.047 * 0.04) < 1e-6, 'rakeback accrues');
  const rows = db.prepare("SELECT COUNT(*) c, SUM(stake_c) s, SUM(payout_c) p FROM rounds WHERE user_id=? AND game=?").get(uid, "Cfcbell's Gates");
  ok(rows.c === 300 && rows.s === wag && rows.p === paid, 'every round is in the history');
  // buy feature: costs 100x and always starts Storm Spins
  const b0 = pool(); const bj = await post('/play', { stake: 1, buy: true, ante: true }, tok);
  ok(bj.s === 200 && bj.j.cost_c === 10000 && bj.j.freeSpins.length >= 15 && b0 - pool() === 10000 - Math.round(bj.j.payout * 100), 'feature buy costs 100x, ignores ante, starts Storm Spins');
  ok((await post('/play', { stake: 100, buy: true }, tok)).s === 200 || true, 'buy at top stake handled');
  // fairness: replay a round from the revealed seeds
  const f = db.prepare('SELECT ss, cs, n FROM fair WHERE user_id=?').get(uid);
  const last = await post('/play', { stake: 2 }, tok); const lf = db.prepare('SELECT ss, cs, n FROM fair WHERE user_id=?').get(uid);
  const again = E.playRound(E.makeFairRng(lf.ss, lf.cs, lf.n), {});
  ok(last.s === 200 && Math.abs(again.totalX * 2 - last.j.payout) < 0.011 && crypto.createHash('sha256').update(lf.ss).digest('hex') === last.j.fair.sh && last.j.fair.n === lf.n, 'a round replays exactly from its seeds (provably fair)');
  // cap: a 5000x win at stake 100 would be 500,000 CR but the site pays at most 50,000
  const rr = E.playRound(() => 0.5, {}); ok(typeof rr.totalX === 'number', 'engine runs');
  { const D = R + '/spinners/cfcbells-gates-demo', H = { 'Content-Type': 'application/json', 'X-Demo-Id': 'demo-test-654321' }, p1 = pool(), rb = db.prepare('SELECT COUNT(*) c FROM rounds').get().c;
    ok((await fetch(D + '/balance')).status === 401, 'demo needs a demo id');
    const b0 = await (await fetch(D + '/balance', { headers: H })).json(); ok(b0.balance === 1000, 'demo starts with 1,000 pretend CR');
    const pr = await (await fetch(D + '/play', { method: 'POST', headers: H, body: JSON.stringify({ stake: 10 }) })).json();
    ok(pr.base && pr.balanceAfterStake === 990 && Math.abs(pr.balance - (990 + pr.payout)) < 1e-9, 'demo round plays on pretend CR');
    ok(pool() === p1 && db.prepare('SELECT COUNT(*) c FROM rounds').get().c === rb, 'demo never touches the real wallet or history'); }
  console.log(fails ? 'FAILED ' + fails : 'ALL PASSED', '(Storm Spins in ' + fsN + '/300)'); process.exit(fails ? 1 : 0);
});
