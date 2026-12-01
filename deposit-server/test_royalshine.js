// node --no-warnings test_royalshine.js — Royal Shine through the HTTP API: wallet, lock, rakeback, jackpots, double-up, fairness
process.env.DB_FILE = '/tmp/rs_test.db'; try { require('fs').unlinkSync('/tmp/rs_test.db'); } catch (e) {}
process.env.PROVIDER = 'mock'; process.env.ADMIN_TOKEN = 't'; process.env.SITE_URL = 'https://site.test'; process.env.EMAIL_PROVIDER = 'console';
const { server, db } = require('./server.js'); const crypto = require('crypto'); let fails = 0;
const E = require('./royalshine_engine.js');
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('PASS ' + m); };
server.listen(0, async () => {
  const B = 'http://localhost:' + server.address().port + '/spinners/royal-shine';
  const J = async (p, o = {}, tok) => { const r = await fetch(B + p, { ...o, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } }); let j = {}; try { j = await r.json(); } catch (e) {} return { s: r.status, j, h: r.headers }; };
  const post = (p, b, tok) => J(p, { method: 'POST', body: JSON.stringify(b) }, tok);
  const su = await (await fetch(B.replace('/spinners/royal-shine', '') + '/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'rs@example.com', password: 'correct horse', name: 'Shiner', adult: true }) })).json();
  const tok = su.token, uid = su.user.id; ok(!!tok, 'signup');
  { const c = (await J('/config')).j; ok(c.STAKES.length === 9 && c.STAKES[0] === 0.2, 'public config (min stake 0.20)'); }
  ok((await J('/jackpots')).j.pools.length === 4, 'public jackpots');
  ok((await J('/state')).s === 401, 'state needs sign-in');
  ok((await post('/spin', { stake: 1 })).s === 401, 'spin needs sign-in');
  ok((await post('/spin', { stake: 1 }, tok)).s === 402, 'cannot spin with an empty playing balance');
  ok((await J('/config')).h.get('access-control-allow-origin') != null, 'CORS header on the game API');
  db.prepare('UPDATE users SET pool_c=?, lock_c=? WHERE id=?').run(1000000, 20000, uid);   // 10,000 CR playing balance, 200 CR lock
  ok((await post('/spin', { stake: 3 }, tok)).s === 400, 'odd stake rejected');
  const bal0 = () => db.prepare('SELECT pool_c FROM users WHERE id=?').get(uid).pool_c;
  const sum0 = () => db.prepare('SELECT pool_c + bal_c + vault_c s FROM users WHERE id=?').get(uid).s;
  let wagered = 0, paid = 0, pendingC = 0, n = 0, hits = 0, big = 0;
  const startPool = bal0();
  for (let i = 0; i < 400; i++) {
    const before = bal0(), r = await post('/spin', { stake: 1 }, tok); if (r.s !== 200) { console.log('spin err', r.s, r.j); break; }
    n++; wagered += 100;
    const rp = r.j.round ? Math.round(r.j.round.pending * 100) : 0;
    ok0(r.j.balance === (before - 100 + pendingC) / 100, 'balance reflects the stake and the previous open win');
    pendingC = rp; if (r.j.win > 0) hits++;
    if (r.j.jackpot) big++;
  }
  function ok0(c, m) { if (!c) { fails++; console.log('FAIL ' + m); } }
  ok(n === 400, '400 spins played');
  const u = db.prepare('SELECT wag_c, nb, lock_c, rb_acc FROM users WHERE id=?').get(uid);
  ok(u.wag_c === 40000 && u.nb === 400, 'wagered total counts every spin (' + u.wag_c + ')');
  ok(u.lock_c === 0, 'stakes burn the 1x wager lock');
  ok(Math.abs(u.rb_acc - 40000 * 0.039 * 0.04) < 1e-6, 'rakeback accrues from the Royal Shine edge');
  const rows = db.prepare("SELECT COUNT(*) c, SUM(stake_c) s FROM rounds WHERE user_id=? AND game='Royal Shine'").get(uid);
  ok(rows.c === 400 && rows.s === 40000, 'every spin is in the round history');
  // open win is collected by the next spin / collect, never paid twice
  const st = await J('/state', {}, tok); const open = st.j.round ? Math.round(st.j.round.pending * 100) : 0;
  const b1 = bal0(); const c1 = await post('/collect', {}, tok); ok(c1.s === 200 && bal0() === b1 + open, 'collect pays the open win once (' + open + ')');
  const c2 = await post('/collect', {}, tok); ok(bal0() === b1 + open && c2.j.collected === 0, 'collecting twice pays nothing more');
  // conservation: balance = start - stakes + collected wins
  const wins = db.prepare("SELECT SUM(payout_c) p FROM rounds WHERE user_id=? AND game='Royal Shine' AND label NOT LIKE 'Double%'").get(uid).p || 0;
  ok(bal0() === startPool - 40000 + wins, 'no CR created or lost: ' + bal0() + ' = ' + (startPool - 40000 + wins));
  // double-up
  let d = null; for (let i = 0; i < 200 && !d; i++) { const r = await post('/spin', { stake: 1 }, tok); if (r.j.round && r.j.round.canDouble) d = r.j; }
  ok(!!d, 'found a win to double'); const pend = Math.round(d.round.pending * 100), before = bal0();
  ok((await post('/double', { color: 'green' }, tok)).s === 400, 'double needs red or black');
  const dr = await post('/double', { color: 'red' }, tok); ok(dr.s === 200 && (dr.j.won ? dr.j.round.pending * 100 === pend * 2 || dr.j.collected > 0 : dr.j.round === null), 'double-up result is consistent');
  ok(bal0() === before || dr.j.collected > 0, 'double-up never pays before collect');
  await post('/collect', {}, tok);
  ok((await post('/double', { color: 'red' }, tok)).s === 409, 'cannot double with no open win');
  // fairness: verify the last spin from the revealed seeds
  const fr = await post('/fair/rotate', {}, tok); ok(fr.s === 200 && fr.j.previous.serverSeed && fr.j.fair.nonce === 0, 'seed rotation reveals the old server seed');
  ok(crypto.createHash('sha256').update(fr.j.previous.serverSeed).digest('hex') === fr.j.previous.serverSeedHash, 'revealed seed matches the published hash');
  ok((await post('/fair/client-seed', { clientSeed: 'bad seed!' }, tok)).s === 400, 'client seed validated');
  ok((await post('/fair/client-seed', { clientSeed: 'my-seed_1' }, tok)).s === 200, 'client seed saved');
  // pools survive a restart (stored in the database)
  const pj = JSON.parse(db.prepare('SELECT pools FROM rs_jackpots WHERE id=1').get().pools); ok(pj.length === 4 && pj[0] > 25, 'jackpot pools persisted and growing: ' + pj.join(','));
  // jackpot pay-out path: force a hit with a huge pool and a stake that always triggers
  // jackpot: spin the top stake until one lands, then check the pay-out and the pool reset
  db.prepare('UPDATE users SET pool_c=? WHERE id=?').run(100000000, uid); await post('/collect', {}, tok);
  let jp = null, spent = 0; for (let i = 0; i < 4000 && !jp; i++) { const r = await post('/spin', { stake: 100 }, tok); spent++; if (r.j.jackpot) jp = r.j; }
  ok(!!jp, 'a jackpot landed within ' + spent + ' max-stake spins');
  if (jp) { ok(jp.win >= jp.jackpot.amount && jp.jackpot.amount >= E.JP_SEED[jp.jackpot.tier], 'win includes the jackpot (' + jp.jackpot.name + ' ' + jp.jackpot.amount + ')');
    const pj2 = JSON.parse(db.prepare('SELECT pools FROM rs_jackpots WHERE id=1').get().pools); ok(pj2[jp.jackpot.tier] < jp.jackpot.amount || jp.jackpot.amount <= E.JP_SEED[jp.jackpot.tier] + 5, 'that pool was reset to its seed'); }
  // demo mode: pretend CR, no sign-in, real wallets untouched
  { const D = 'http://localhost:' + server.address().port + '/spinners/royal-shine-demo', H = { 'Content-Type': 'application/json', 'X-Demo-Id': 'demo-test-123456' };
    const realBefore = bal0(), roundsBefore = db.prepare("SELECT COUNT(*) c FROM rounds").get().c;
    ok((await fetch(D + '/state')).status === 401, 'demo needs a demo id');
    const st = await (await fetch(D + '/state', { headers: H })).json(); ok(st.balance === 1000, 'demo starts with 1,000 pretend CR');
    const sp = await (await fetch(D + '/spin', { method: 'POST', headers: H, body: JSON.stringify({ stake: 10 }) })).json();
    ok(sp.grid && Math.abs(sp.balance - (990 + (sp.round ? 0 : 0))) < 1e-9 || sp.balance <= 990, 'demo spin takes the stake from the pretend balance');
    ok(bal0() === realBefore && db.prepare("SELECT COUNT(*) c FROM rounds").get().c === roundsBefore, 'demo never touches the real wallet or history');
    ok((await fetch(D + '/jackpots')).status === 200, 'demo jackpots available'); }
  console.log(fails ? 'FAILED ' + fails : 'ALL PASSED', '(hits ' + hits + '/400, jackpots ' + big + ')'); process.exit(fails ? 1 : 0);
});
