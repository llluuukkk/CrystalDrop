// node --no-warnings test_poker_demo.js — the owner-only practice table: bots play, no real CR moves, others are refused
process.env.DB_FILE = '/tmp/poker_demo_test.db'; try { require('fs').unlinkSync('/tmp/poker_demo_test.db'); } catch (e) {}
Object.assign(process.env, { PROVIDER: 'mock', ADMIN_TOKEN: 't', SITE_URL: 'https://site.test', EMAIL_PROVIDER: 'console', POKER: 'on', POKER_DEMO: 'tomkins@example.com', POKER_RATE: '5000', POKER_BOT_MS: '0.01', POKER_GAP_MS: '20', POKER_RUN_MS: '20', PAY_RATE: '9999' });
const { server, db, POKER } = require('./server.js'); let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('PASS ' + m); };
server.listen(0, async () => {
  const B = 'http://localhost:' + server.address().port;
  const J = async (p, o = {}, tok, ip) => { const r = await fetch(B + p, { ...o, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) } }); let j = {}; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
  const post = (p, b, tok, ip) => J(p, { method: 'POST', body: JSON.stringify(b) }, tok, ip);
  const mk = async (n, ip) => { const su = await post('/auth/signup', { email: n + '@example.com', password: 'correct horse', name: n, adult: true }, null, ip); if (!su.j.user) console.log('signup', su.s, JSON.stringify(su.j)); return { tok: su.j.token, id: su.j.user.id }; };
  const O = await mk('Tomkins', '1.1.1.1'), X = await mk('Wilson', '2.2.2.2');
  db.prepare('UPDATE users SET bal_c=5000, lock_c=0, email_verified=1').run();
  const bal = id => db.prepare('SELECT bal_c FROM users WHERE id=?').get(id).bal_c;
  ok((await J('/poker/lobby', {}, O.tok)).j.demo === true, 'the owner sees the practice option');
  ok((await J('/poker/lobby', {}, X.tok)).j.demo === false, 'other players do not');
  let r = await post('/poker/demo/start', {}, X.tok, '2.2.2.2'); ok(r.s === 400, 'a stranger cannot start it');
  r = await post('/poker/demo/start', {}, O.tok, '1.1.1.1'); ok(r.s === 200 && /^demo-/.test(r.j.table), 'the owner starts a practice table'); const tid = r.j.table;
  ok((await J('/poker/lobby', {}, O.tok)).j.me.table === tid, 'lobby resumes the practice table');
  ok((await J('/poker/state?table=' + tid, {}, X.tok, '2.2.2.2')).s === 400, 'nobody else can look at it');
  let hands = 0, errs = 0, lastNo = 0, hole = 0, leaked = 0;
  for (let loop = 0; loop < 4000 && hands < 12; loop++) {
    POKER.step(); await new Promise(r => setTimeout(r, 15));
    const st = (await J('/poker/state?table=' + tid, {}, O.tok, '1.1.1.1')).j; if (st.error) { console.log('state error', st.error); break; } if (st.same) continue;
    st.seats.forEach(s => { if (s && !s.me && s.hole && s.hole[0] !== '??' && st.live) leaked++; if (s && s.me && s.hole) hole++; });
    if (st.last && st.last.no > lastNo) { lastNo = st.last.no; hands = lastNo; }
    if (st.turn) { const o = st.opts, x = Math.random(); const a = x < .15 ? (o.toCall ? 'fold' : 'check') : (o.toCall ? 'call' : 'check'); const rr = await post('/poker/act', { table: tid, a }, O.tok, '1.1.1.1'); if (rr.s !== 200) { errs++; console.log('act error', rr.j.error); } }
  }
  ok(hands >= 12, 'bots and the owner played ' + hands + ' hands (limit was 12 hands)'); ok(errs === 0, 'the owner\'s actions were accepted'); ok(leaked === 0 && hole > 0, 'the owner sees only their own cards');
  ok(bal(O.id) === 5000, 'no real CR moved'); ok(db.prepare('SELECT COUNT(*) n FROM poker_seats').get().n === 0 && db.prepare('SELECT COUNT(*) n FROM poker_hands').get().n === 0, 'nothing was written to the poker tables (no rake, no seats)');
  ok(!POKER.admin.overview().tables.some(t => /demo/.test(t.id)), 'it is not listed as a real table');
  r = await post('/poker/leave', {}, O.tok, '1.1.1.1'); ok(r.s === 200 && r.j.cash === 0, 'leaving closes it and pays nothing');
  ok((await J('/poker/lobby', {}, O.tok)).j.me === null, 'the owner is no longer seated');
  server.close(); POKER.shutdown(); console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0);
});
