// node --no-warnings test_poker.js — real players at real tables over HTTP: money is conserved, cards stay hidden, rules are enforced
process.env.DB_FILE = '/tmp/poker_test.db'; try { require('fs').unlinkSync('/tmp/poker_test.db'); } catch (e) {}
Object.assign(process.env, { PROVIDER: 'mock', ADMIN_TOKEN: 't', SITE_URL: 'https://site.test', EMAIL_PROVIDER: 'console', POKER: 'on', POKER_GAP_MS: '20', POKER_RUN_MS: '20', POKER_TURN_MS: '25000', PAY_RATE: '9999', POKER_RATE: '5000' });
const { server, db, POKER } = require('./server.js'); let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('PASS ' + m); };
server.listen(0, async () => {
  const B = 'http://localhost:' + server.address().port;
  const J = async (p, o = {}, tok, ip) => { const r = await fetch(B + p, { ...o, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) } }); let j = {}; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
  const post = (p, b, tok, ip) => J(p, { method: 'POST', body: JSON.stringify(b) }, tok, ip);
  const U = []; for (let i = 0; i < 5; i++) { const su = await post('/auth/signup', { email: 'pk' + i + '@example.com', password: 'correct horse', name: 'Pk' + i, adult: true }); U.push({ tok: su.j.token, id: su.j.user.id, ip: '10.0.0.' + (i + 1) }); }
  db.prepare('UPDATE users SET bal_c=100000, lock_c=0, email_verified=1').run();
  const poolOf = id => db.prepare('SELECT bal_c FROM users WHERE id=?').get(id).bal_c;
  ok((await J('/poker/lobby')).s === 401, 'poker needs sign-in');
  const lb = await J('/poker/lobby', {}, U[0].tok); ok(lb.j.stakes.length === 3 && lb.j.stakes[1].tables[0].id === 's2-1', 'lobby lists three stake levels with tables');
  // rules for sitting down
  db.prepare('UPDATE users SET lock_c=100000 WHERE id=?').run(U[4].id); let r = await post('/poker/sit', { table: 's2-1', seat: 0, buyin: 100 }, U[4].tok, U[4].ip); ok(r.s === 400 && /played through/.test(r.j.error), 'bought CR must be played through before poker');
  db.prepare('UPDATE users SET lock_c=0 WHERE id=?').run(U[4].id);
  r = await post('/poker/sit', { table: 's2-1', seat: 0, buyin: 5 }, U[0].tok, U[0].ip); ok(r.s === 400 && /Buy in between 80 and 200/.test(r.j.error), 'buy-in range is enforced (40 to 100 big blinds)');
  r = await post('/poker/sit', { table: 's2-1', seat: 0, buyin: 5000 }, U[0].tok, U[0].ip); ok(r.s === 400, 'cannot buy in above the maximum');
  db.prepare('UPDATE users SET bal_c=1000 WHERE id=?').run(U[3].id); r = await post('/poker/sit', { table: 's2-1', seat: 3, buyin: 100 }, U[3].tok, U[3].ip); ok(r.s === 400 && /in your balance/.test(r.j.error), 'cannot sit with more than you have in play'); db.prepare('UPDATE users SET bal_c=100000 WHERE id=?').run(U[3].id);
  for (let i = 0; i < 4; i++) { r = await post('/poker/sit', { table: 's2-1', seat: i, buyin: 100 }, U[i].tok, U[i].ip); ok(r.s === 200, 'player ' + i + ' sits down'); }
  ok(poolOf(U[0].id) === 100000 - 10000, 'buy-in leaves the playing balance');
  r = await post('/poker/sit', { table: 's2-1', seat: 4, buyin: 100 }, U[4].tok, U[0].ip); ok(r.s === 400 && /connection/.test(r.j.error), 'two players on one connection cannot share a table');
  r = await post('/poker/sit', { table: 's2-1', seat: 4, buyin: 100 }, U[0].tok, U[0].ip); ok(r.s === 400 && /already seated/.test(r.j.error), 'one table at a time');
  const start = U.slice(0, 4).reduce((a, u) => a + poolOf(u.id), 0) + 4 * 10000;   // pools plus chips on the table
  // play real hands over HTTP
  let leaked = 0, hole = 0, errors = 0, hands = 0, lastNo = 0, acts = 0; const t = POKER.tables.get('s2-1');
  for (let loop = 0; loop < 4000 && hands < 40; loop++) {
    POKER.step();
    for (const u of U.slice(0, 4)) {
      const st = (await J('/poker/state?table=s2-1', {}, u.tok, u.ip)).j; if (st.error) { console.log('state error', st.error); process.exit(1); } if (st.same) continue;
      if (st.mySeat >= 0 && st.seats[st.mySeat].stack < 4000 && !st.live) { await post('/poker/topup', { amount: 60 }, u.tok, u.ip); await post('/poker/sitout', { v: false }, u.tok, u.ip); }
      st.seats.forEach(s => { if (s && !s.me && s.hole && s.hole[0] !== '??' && st.live && !st.runout) leaked++; if (s && s.me && s.hole && s.hole[0] !== '??') hole++; });
      if (st.last && st.last.no > lastNo) { lastNo = st.last.no; hands = st.last.no; }
      if (st.turn) { const o = st.opts, x = Math.random(); let a, amt = 0; if (x < 0.1) a = o.toCall > 0 ? 'fold' : 'check'; else if (x < 0.75) a = o.toCall > 0 ? 'call' : 'check'; else if (o.canRaise) { a = 'raise'; amt = Math.min(o.maxTo, o.minRaiseTo + Math.floor(Math.random() * 400)) / 100; } else a = o.toCall > 0 ? 'call' : 'check';
        const res = await post('/poker/act', { table: 's2-1', a, amt }, u.tok, u.ip); acts++; if (res.s !== 200) { errors++; console.log('act error', a, amt, res.j.error); } }
    }
  }
  ok(hands >= 40 && acts > 100, 'played ' + hands + ' hands with ' + acts + ' actions over HTTP'); ok(errors === 0, 'every legal action was accepted'); ok(leaked === 0, 'opponents\' hole cards were never sent while a hand was live'); ok(hole > 0, 'a player sees their own cards');
  const inPlay = U.slice(0, 4).reduce((a, u) => a + poolOf(u.id), 0), onTable = t.seats.reduce((a, s) => a + (s ? s.stack + (t.live ? s.total : 0) : 0), 0);
  ok(inPlay + onTable + t.rakeTotal === start, 'no chip created or lost: pools + table + rake = what went in (' + t.rakeTotal + ' cents of rake)');
  const rk = db.prepare('SELECT COALESCE(SUM(rake_c),0) r, COUNT(*) n FROM poker_hands').get(); ok(rk.n >= 40 && rk.r > 0, 'hands and rake are recorded for the admin');
  ok((await post('/poker/act', { table: 's2-1', a: 'fold' }, U[4].tok, U[4].ip)).s === 400, 'a player who is not seated cannot act');
  const mover = t.live ? t.seats[t.actor].uid : null; if (mover) { const other = U.find(u => u.id !== mover && t.idx(u.id) >= 0); ok((await post('/poker/act', { table: 's2-1', a: 'check' }, other.tok, other.ip)).s === 400, 'acting out of turn is refused'); }
  // top up and cash out
  r = await post('/poker/topup', { amount: 5000 }, U[0].tok, U[0].ip); ok(r.s === 400 && /most/.test(r.j.error), 'top-up cannot pass the table maximum');
  const before = poolOf(U[1].id), stackNow = () => { const s = t.seats[t.idx(U[1].id)]; return s ? s.stack : 0; };
  r = await post('/poker/leave', {}, U[1].tok, U[1].ip); ok(r.s === 200 && poolOf(U[1].id) === before + r.j.cash && !db.prepare('SELECT 1 FROM poker_seats WHERE uid=?').get(U[1].id), 'leaving pays the chips back to the playing balance and frees the seat');
  const after = U.slice(0, 4).reduce((a, u) => a + poolOf(u.id), 0) + t.seats.reduce((a, s) => a + (s ? s.stack + (t.live ? s.total : 0) : 0), 0) + t.rakeTotal; ok(after === start, 'still conserved after a player left (even mid-hand)');
  // restart: chips of every seat come back
  const seated = db.prepare('SELECT * FROM poker_seats').all(), owed = seated.reduce((a, x) => a + x.stack_c, 0), poolsBefore = U.reduce((a, u) => a + poolOf(u.id), 0);
  require('./poker.js')({ db, send: () => {}, readBody: async () => '', authUser: () => null, cfg: {}, PLAY: require('./server.js').POKER ? { kit: { tx: fn => { db.exec('BEGIN IMMEDIATE'); try { const x = fn(); db.exec('COMMIT'); return x; } catch (e) { db.exec('ROLLBACK'); throw e; } }, W: id => db.prepare('SELECT bal_c,pool_c,vault_c,lock_c FROM users WHERE id=?').get(id), toCR: c => c / 100 } } : null }).shutdown();
  ok(db.prepare('SELECT COUNT(*) n FROM poker_seats').get().n === 0 && U.reduce((a, u) => a + poolOf(u.id), 0) === poolsBefore + owed, 'after a restart every seat gets its chips back');
  server.close(); console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0);
});
