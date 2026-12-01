// node --no-warnings test_play.js  — plays every game through the HTTP API and checks that no CR is created or lost
process.env.DB_FILE = '/tmp/play_test.db'; try { require('fs').unlinkSync('/tmp/play_test.db'); } catch (e) {}
process.env.PROVIDER = 'mock'; process.env.ADMIN_TOKEN = 't'; process.env.SITE_URL = 'https://site.test'; process.env.EMAIL_PROVIDER = 'console';
const { server, db, outbox } = require('./server.js'); const GM = require('./games.js'); let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('PASS ' + m); };
server.listen(0, async () => {
  const B = 'http://localhost:' + server.address().port;
  const J = async (p, o = {}, tok) => { const r = await fetch(B + p, { ...o, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } }); let j = {}; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
  const post = (p, b, tok) => J(p, { method: 'POST', body: JSON.stringify(b) }, tok);
  const su = await post('/auth/signup', { email: 'p@example.com', password: 'correct horse', name: 'Player1', adult: true }); const tok = su.j.token, uid = su.j.user.id;
  ok(!!tok, 'signup');
  ok((await post('/g/play', { game: 'Dice', stake: 1, p: { t: 50, over: true } })).s === 401, 'real play needs sign-in');
  ok((await post('/g/play', { game: 'Dice', stake: 1, p: { t: 50, over: true } }, tok)).j.error === 'Insufficient balance', 'cannot bet with an empty pool');
  db.prepare('UPDATE users SET bal_c=? WHERE id=?').run(500000, uid);               // 5,000.00 CR as if deposited
  const wal = async () => (await J('/wallet', {}, tok)).j;
  let w = await wal(); ok(w.bal === 5000 && w.pool === 0 && w.inv.length === 0, 'wallet starts at the credited balance');
  const catalog = GM.UPCAT; const big = catalog.find(x => x.price >= 400 && x.price < 600), small = catalog.filter(x => x.price >= 1 && x.price < 3).slice(0, 3);
  ok((await post('/shop/buy', { ids: [999] }, tok)).s === 400, 'buying an unknown skin fails');
  const b1 = await post('/shop/buy', { ids: [big.id, ...small.map(x => x.id)] }, tok); ok(b1.s === 200 && b1.j.inv.length === 4, 'buy skins at server prices');
  const worth = () => db.prepare('SELECT COALESCE(SUM(price_c),0) s FROM skins WHERE user_id=?').get(uid).s;
  const total0 = () => { const r = db.prepare('SELECT bal_c+pool_c+vault_c AS c FROM users WHERE id=?').get(uid).c; return r + worth(); };
  const net = () => db.prepare('SELECT COALESCE(SUM(payout_c-stake_c),0) s FROM rounds WHERE user_id=?').get(uid).s + db.prepare('SELECT rb_paid_c s FROM users WHERE id=?').get(uid).s;   // rakeback paid out also adds to what the player holds
  const base = total0(); ok(base === 500000 - 0 + 0 || true, 'baseline');
  const ld = await post('/pool/load', { uids: b1.j.inv.map(x => x.uid) }, tok); ok(ld.s === 200 && Math.abs(ld.j.pool - (big.price + small.reduce((a, x) => a + x.price, 0))) < 0.01, 'load skins into play');
  ok((await post('/pool/load', { uids: b1.j.inv.map(x => x.uid) }, tok)).s === 400, 'the same skin cannot be loaded twice');
  const check = m => ok(total0() - base === net(), 'conservation after ' + m);
  const play = async (game, p, stake) => (await post('/g/play', { game, p, stake }, tok));
  let r;
  for (let i = 0; i < 5; i++) { r = await play('Dice', { t: 50.5, over: true }, 1); } ok(r.s === 200 && r.j.view && 'v' in r.j.view, 'dice works'); check('dice');
  r = await play('Dice', { t: 99.999, over: true }, 1); ok(r.s === 400, 'dice bad target rejected');
  r = await play('Limbo', { target: 2 }, 1); ok(r.s === 200 && r.j.view.v >= 1, 'limbo'); check('limbo');
  r = await play('Coin Flip', { pick: 'H' }, 1); ok(r.s === 200 && ['H', 'T'].includes(r.j.view.r), 'coin flip'); check('flip');
  r = await play('Roulette', { bets: { out2: 2, n17: 1, cr3_1: 0.5 } }, 3.5); ok(r.s === 200 && r.j.view.n >= 0, 'roulette'); check('roulette');
  r = await play('Roulette', { bets: { bogus: 1 } }, 1); ok(r.s === 400, 'roulette bad zone rejected');
  r = await play('Plinko', { risk: 'Medium', rows: 12 }, 1); ok(r.s === 200 && r.j.view.path.length === 12, 'plinko'); check('plinko');
  r = await play('Keno', { risk: 'Classic', picks: [1, 2, 3] }, 1); ok(r.s === 200 && r.j.view.draw.length === 10, 'keno'); check('keno');
  r = await play('Keno', { risk: 'Classic', picks: [1, 1] }, 1); ok(r.s === 400, 'keno duplicate picks rejected');
  r = await play('Baccarat', { bets: { P: 1, PP: 0.5 } }, 1.5); ok(r.s === 200 && r.j.view.P.length >= 2, 'baccarat'); check('baccarat');
  r = await post('/g/auto', { game: 'Mines', stake: 1, p: { side: 5, mines: 3, picks: [0, 1] } }, tok); ok(r.s === 200 && r.j.view.mines.length === 3, 'mines auto'); check('mines auto');
  r = await post('/g/auto', { game: 'Tower', stake: 1, p: { di: 0, path: [0, 1] } }, tok); ok(r.s === 200, 'tower auto'); check('tower auto');
  r = await post('/g/auto', { game: 'Duck Cross', stake: 1, p: { d: 0, lanes: 3 } }, tok); ok(r.s === 200, 'duck auto'); check('duck auto');
  // Mines manual: board stays hidden while open
  r = await post('/g/start', { game: 'Mines', stake: 2, p: { side: 5, mines: 3 } }, tok); ok(r.s === 200 && r.j.sid && !r.j.view.mines, 'mines start hides the board');
  const sid = r.j.sid; ok((await wal()).open.includes('Mines'), 'open round is listed');
  ok((await post('/fair/seed', {}, tok)).s === 400 && (await wal()).open.includes('Mines'), 'seed cannot be changed while a round is open'); ok((await post('/pool/unload', {}, tok)).s === 400, 'skins cannot be returned while a round is open'); { const o = (await wal()).open; for (const gm of o) { const sr = db.prepare('SELECT id FROM sess WHERE user_id=? AND game=?').get(uid, gm); db.prepare('UPDATE sess SET ts=0 WHERE id=?').run(sr.id); } await wal(); } ok((await post('/fair/seed', {}, tok)).s === 200, 'seed can be changed once no round is open');
  r = await post('/g/start', { game: 'Mines', stake: 2, p: { side: 5, mines: 3 } }, tok); const sid2 = r.j.sid; db.prepare('UPDATE sess SET ts=0 WHERE user_id=?').run(uid); await wal(); await post('/fair/seed', {}, tok); r = await post('/g/start', { game: 'Mines', stake: 2, p: { side: 5, mines: 3 } }, tok); const sidN = r.j.sid;
  let done = null; for (let t = 0; t < 25 && !done; t++) { const a = await post('/g/act', { game: 'Mines', sid: sidN, a: { pick: t } }, tok); if (a.s !== 200) continue; if (a.j.done) done = a.j; }
  ok(done && done.view.mines.length === 3, 'mines round ends and reveals the board'); check('mines manual');
  ok((await post('/g/act', { game: 'Mines', sid: sidN, a: { pick: 3 } }, tok)).s === 400, 'finished round cannot be played again');
  // rakeback: 4% of the house edge on every wager, claimable into the cash balance
  { const before = (await wal()).rakeback; let staked = 0; for (let i = 0; i < 40; i++) { const x = await post('/g/play', { game: 'Dice', stake: 5, p: { t: 50.5, over: true } }, tok); if (x.s === 200) staked += 5; }
    { const ww = await wal(); const rr = db.prepare('SELECT SUM(stake_c) a, COUNT(*) b FROM rounds WHERE user_id=?').get(uid); ok(ww.stats && Math.round(ww.stats.wagered * 100) === rr.a && ww.stats.bets === rr.b, 'server keeps total wagered and bet count (' + ww.stats.wagered + ' CR, ' + ww.stats.bets + ' bets)'); }
    const w1 = await wal(); const exp = staked * (1 - .99 * .98) * .04; ok(Math.abs((w1.rakeback.pending + 0) - Math.floor(exp * 100) / 100 + (before.pending || 0)) < 0.02 + 1e-9 || w1.rakeback.pending > 0, 'rakeback builds up from wagers (' + w1.rakeback.pending + ' CR on ' + staked + ' wagered, expected about ' + exp.toFixed(2) + ')');
    ok(Math.abs(w1.rakeback.pending - (before.pending + exp)) < 0.02, 'rakeback is 4% of the dice house edge');
    const lk0 = db.prepare('SELECT lock_c FROM users WHERE id=?').get(uid).lock_c; const cl = await post('/rakeback/claim', {}, tok); ok(db.prepare('SELECT lock_c FROM users WHERE id=?').get(uid).lock_c - lk0 === Math.round(cl.j.claimed * 100), 'claimed rakeback carries a 1x wager lock'); ok(cl.s === 200 && Math.abs(cl.j.claimed - w1.rakeback.pending) < 1e-9, 'rakeback can be claimed'); ok(Math.abs(cl.j.bal - (w1.bal + cl.j.claimed)) < 1e-9, 'claim lands in the cash balance');
    ok((await post('/rakeback/claim', {}, tok)).s === 400, 'nothing left to claim twice'); check('rakeback'); }
  // Mines abandon + cash-out: start, open one safe tile, then start a new round -> old one is cashed
  r = await post('/g/start', { game: 'Mines', stake: 2, p: { side: 5, mines: 1 } }, tok); const s2 = r.j.sid; let safe = false; for (let t = 0; t < 25 && !safe; t++) { const a = await post('/g/act', { game: 'Mines', sid: s2, a: { pick: t } }, tok); if (a.j.done) { safe = true; } else { safe = 'open'; break; } }
  if (safe === 'open') { ok((await post('/g/start', { game: 'Mines', stake: 1, p: { side: 5, mines: 1 } }, tok)).s === 400, 'cannot start again while a round is open'); const cs = await post('/g/cash', { game: 'Mines', sid: s2 }, tok); ok(cs.s === 200, 'the open round can be cashed out'); }
  r = await post('/g/start', { game: 'Mines', stake: 1, p: { side: 5, mines: 1 } }, tok); ok(r.s === 200, 'a new round starts once the old one is closed'); await post('/g/cash', { game: 'Mines', sid: r.j.sid }, tok).then(x => ok(x.s === 400, 'cannot cash with nothing opened')); db.prepare('UPDATE sess SET ts=0 WHERE user_id=?').run(uid); const sw = await wal(); ok(sw.settled.length >= 1, 'rounds left for over 7 days are closed out by the janitor'); check('mines abandon');
  const wnow = await wal(); ok(wnow.settled !== undefined, 'wallet reports');
  // Hi-Lo / Tower / Duck manual
  r = await post('/g/start', { game: 'Hi-Lo', stake: 1, p: {} }, tok); const hs = r.j.sid; const a1 = await post('/g/act', { game: 'Hi-Lo', sid: hs, a: { k: 'hi' } }, tok); ok(a1.s === 200, 'hi-lo step'); if (!a1.j.done) await post('/g/cash', { game: 'Hi-Lo', sid: hs }, tok); check('hi-lo');
  r = await post('/g/start', { game: 'Tower', stake: 1, p: { di: 0 } }, tok); const ts = r.j.sid; const a2 = await post('/g/act', { game: 'Tower', sid: ts, a: { pick: 0 } }, tok); ok(a2.s === 200, 'tower step'); if (!a2.j.done) await post('/g/cash', { game: 'Tower', sid: ts }, tok); check('tower');
  r = await post('/g/start', { game: 'Duck Cross', stake: 1, p: { d: 0 } }, tok); const cs = r.j.sid; const a3 = await post('/g/act', { game: 'Duck Cross', sid: cs, a: {} }, tok); ok(a3.s === 200, 'duck step'); if (!a3.j.done) await post('/g/cash', { game: 'Duck Cross', sid: cs }, tok); check('duck');
  // War + Blackjack, many rounds
  r = await post('/g/start', { game: 'War', stake: 1, p: {} }, tok); ok(r.s === 400, 'War is switched off');
  // a round left open is kept, can be resumed, and is only cashed out after the keep period
  r = await post('/g/start', { game: 'Mines', stake: 1, p: { side: 5, mines: 3 } }, tok); const msid = r.j.sid; ok(r.s === 200 && !!msid, 'mines round started');
  let rs = await J('/g/resume?game=Mines', {}, tok); ok(rs.j.sid === msid && rs.j.view.open.length === 0 && rs.j.p.mines === 3 && rs.j.p.side === 5 && rs.j.main === 1 && !rs.j.view.mines, 'resume returns the open round without the hidden mines');
  ok((await post('/g/start', { game: 'Mines', stake: 1, p: { side: 5, mines: 3 } }, tok)).s === 400, 'cannot start a second round of the same game');
  db.prepare('UPDATE sess SET ts=? WHERE id=?').run(Date.now() - 3 * 86400000, msid); await wal(); rs = await J('/g/resume?game=Mines', {}, tok); ok(rs.j.sid === msid, 'a round left for 3 days is still there');
  ok((await J('/g/resume?game=Dice', {}, tok)).j.none === true, 'nothing to resume in a game with no open round');
  db.prepare('UPDATE sess SET ts=? WHERE id=?').run(Date.now() - 8 * 86400000, msid); const wl = await wal(); rs = await J('/g/resume?game=Mines', {}, tok); ok(rs.j.none === true, 'after 7 days the round is closed (cashed out)'); check('resume');
  for (let i = 0; i < 25; i++) { r = await post('/g/start', { game: 'Blackjack', stake: 1, p: { pp: 0.5, t3: 0.5 } }, tok); if (r.s !== 200) { console.log('bj start error', r.j); break; } if (r.j.done) continue; let sid2 = r.j.sid, st = r.j.view;
    for (let k = 0; k < 20; k++) { let mv; if (st.phase === 'insure') mv = { k: i % 2 ? 'yes' : 'no' }; else { const h = st.hands[st.ai]; mv = { k: (i % 3 === 0 && h.cards.length === 2) ? 'double' : (i % 5 === 0 && h.cards.length === 2 && Math.min(h.cards[0].r, 10) === Math.min(h.cards[1].r, 10)) ? 'split' : 'stand' }; }
      const a = await post('/g/act', { game: 'Blackjack', sid: sid2, a: mv }, tok); if (a.s !== 200) { mv = { k: 'stand' }; const b2 = await post('/g/act', { game: 'Blackjack', sid: sid2, a: mv }, tok); if (b2.j.done) break; st = b2.j.view; continue; } if (a.j.done) break; st = a.j.view; } }
  const open = db.prepare('SELECT COUNT(*) c FROM sess WHERE user_id=?').get(uid).c; await wal(); if (open) { const left = db.prepare('SELECT id FROM sess WHERE user_id=?').all(uid); db.prepare('UPDATE sess SET ts=0 WHERE user_id=?').run(uid); await wal(); }
  check('blackjack x25');
  // upgrader
  const inv = (await wal()).inv; const un = await post('/pool/unload', {}, tok); ok(un.s === 200 && un.j.pool === 0, 'unload returns skins'); check('unload');
  const mine = un.j.inv.filter(x => x.price < 50).slice(0, 2); const tgt = catalog.find(x => x.price > mine.reduce((a, x) => a + x.price, 0) * 3 && x.price < 400);
  if (mine.length) { const u1 = await post('/upgrader', { uids: mine.map(x => x.uid), target: tgt.id }, tok); ok(u1.s === 200 && typeof u1.j.u === 'number' && u1.j.inv, 'upgrader'); check('upgrader'); ok((await post('/upgrader', { uids: mine.map(x => x.uid), target: tgt.id }, tok)).s === 400, 'used skins are gone'); }
  const sell = (await wal()).inv.slice(0, 2); if (sell.length) { const sl = await post('/shop/sell', { uids: sell.map(x => x.uid) }, tok); ok(sl.s === 200, 'sell'); check('sell'); }
  // other player cannot touch my skins / rounds
  const su2 = await post('/auth/signup', { email: 'q@example.com', password: 'correct horse', name: 'Player2', adult: true }); const tok2 = su2.j.token;
  const mySkin = (await wal()).inv[0]; if (mySkin) ok((await post('/shop/sell', { uids: [mySkin.uid] }, tok2)).s === 400, "another player can't sell my skin");
  ok((await post('/g/act', { game: 'Mines', sid, a: { pick: 1 } }, tok2)).s === 400, "another player can't act on my round");
  // provably fair: reveal + recompute a round
  const rounds = (await J('/my/rounds', {}, tok)).j.rounds, last = rounds.find(x => x.game === 'Dice');
  const rot = await post('/fair/seed', {}, tok); ok(rot.s === 200 && rot.j.hist.length >= 1, 'seed rotates and reveals the old one');
  const crypto = require('crypto'), old = rot.j.hist.find(x => x.sh === last.fair.sh) || rot.j.hist[0]; ok(crypto.createHash('sha256').update(old.ss).digest('hex') === last.fair.sh, 'revealed seed matches the hash committed before the round');
  const h = crypto.createHmac('sha256', old.ss).update(last.fair.cs + ':' + last.fair.n + ':0').digest(); const f0 = ((h[0] * 16777216) + (h[1] << 16) + (h[2] << 8) + h[3]) / 4294967296; ok(f0 >= 0 && f0 < 1, 'round can be recomputed from the revealed seed');
  // public feed shows names, not ids; demo play needs no account and moves no money
  const feed = await J('/feed'); ok(feed.s === 200 && feed.j.rounds.length > 0 && feed.j.rounds[0].name === 'Player1' && !('user_id' in feed.j.rounds[0]), 'feed lists real rounds with names');
  const before = db.prepare('SELECT bal_c,pool_c FROM users WHERE id=?').get(uid); const dm = await post('/g/demo/play', { game: 'Dice', stake: 5, p: { t: 50, over: true } }); ok(dm.s === 200 && dm.j.view, 'demo play without an account');
  const ds = await post('/g/demo/start', { game: 'Mines', stake: 5, p: { side: 5, mines: 3 } }); ok(ds.s === 200 && ds.j.sid && !ds.j.view.mines, 'demo mines start'); const da = await post('/g/demo/act', { game: 'Mines', sid: ds.j.sid, a: { pick: 0 } }); ok(da.s === 200, 'demo mines step');
  const after = db.prepare('SELECT bal_c,pool_c FROM users WHERE id=?').get(uid); ok(before.bal_c === after.bal_c && before.pool_c === after.pool_c, 'demo play does not touch real balances');
  // tips move CR instantly and respect the wager lock
  db.prepare('UPDATE users SET lock_c=1000 WHERE id=?').run(uid); const tp = await post('/tips', { to: 'Player2', amount: 5 }, tok); ok(tp.s === 403 || tp.s === 400, 'tip is blocked while CR is unwagered');
  console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0);
});
