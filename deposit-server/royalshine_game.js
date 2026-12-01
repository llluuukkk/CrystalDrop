'use strict';
// Royal Shine — CrystalDrop Spinner API with a global (shared) jackpot.
// Mount:  app.use('/api/spinners/royal-shine', createRoyalShine({ adapter }).handler)
// Works with Express or a plain Node http server (it parses JSON itself when req.body is missing).
const E = require('./royalshine_engine.js');

function createRoyalShine({ adapter }){
  if(!adapter) throw new Error('royal-shine: adapter required');
  const A = adapter;
  let pools = null;                      // global jackpot pools, CR
  const sse = new Set();                 // live jackpot listeners
  const locks = new Map();               // per-user serial queue

  async function loadPools(){
    if(pools) return pools;
    const saved = await A.loadJackpots();
    pools = Array.isArray(saved) && saved.length===4 ? saved.map((v,k)=>Math.min(Number(v),E.JP_MAX[k])) : E.JP_SEED.slice();
    return pools;
  }
  const jpPublic = () => pools.map(v=>E.round2(v));

  // ---- live feed (Server-Sent Events) ----
  let pending = false;
  function pushPools(){ if(pending) return; pending = true;
    setTimeout(()=>{ pending=false; broadcast('pools', { pools: jpPublic() }); }, 1000); }
  function broadcast(event, data){
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for(const res of sse){ try{ res.write(msg); }catch(e){ sse.delete(res); } }
  }
  setInterval(()=>{ for(const res of sse){ try{ res.write(': ping\n\n'); }catch(e){ sse.delete(res); } } }, 25000).unref();

  // ---- per-user state: seeds, nonce, open round ----
  async function getState(uid){
    let s = await A.loadUserState(uid);
    if(!s){ s = { serverSeed:E.newServerSeed(), clientSeed:E.newServerSeed().slice(0,16), nonce:0, round:null }; await A.saveUserState(uid, s); }
    return s;
  }
  function withLock(uid, fn){
    const prev = locks.get(uid) || Promise.resolve();
    const run = prev.then(fn, fn);
    locks.set(uid, run.catch(()=>{}));
    return run;
  }
  const fairView = s => ({ serverSeedHash:E.sha256(s.serverSeed), clientSeed:s.clientSeed, nonce:s.nonce });
  const roundView = r => r ? { pending:r.pending, step:r.step, stake:r.stake, nonce:r.nonce, canDouble: r.step<E.DOUBLE_MAX_STEPS && r.pending*2<=E.MAX_PAYOUT } : null;

  async function settle(uid, s, reason){
    const r = s.round; if(!r) return;
    if(r.pending>0) await A.credit(uid, r.pending, { game:'royal-shine', reason, nonce:r.nonce });
    s.round = null;
  }

  // ---- actions ----
  async function spin(uid, body){
    const stake = Number(body.stake);
    if(!E.STAKES.some(v=>Math.abs(v-stake)<1e-9)) throw httpErr(400,'Invalid stake');
    await loadPools();
    return withLock(uid, async()=>{
      const s = await getState(uid);
      if(s.round){ await settle(uid, s, 'collect'); await A.saveUserState(uid, s); }   // spinning collects any open win (saved before the debit so it can never be paid twice)
      await A.debit(uid, stake, { game:'royal-shine', reason:'stake', nonce:s.nonce+1 }); // throws if not enough balance
      s.nonce += 1;
      const o = E.spinOutcome(s.serverSeed, s.clientSeed, s.nonce, stake);
      // contribute to the shared pools
      E.contribute(pools, stake);
      let jackpot = null;
      if(o.jackpotHit){
        const amount = E.round2(pools[o.tier]);          // paid in full (pools are limited by JP_MAX, not by the 50,000 CR round rule)
        pools[o.tier] = E.JP_SEED[o.tier];
        jackpot = { tier:o.tier, name:E.JP_NAMES[o.tier], amount, sequence:o.vaultSeq };
        const player = A.publicName ? await A.publicName(uid) : null;
        setTimeout(()=>broadcast('jackpot', { tier:o.tier, name:E.JP_NAMES[o.tier], amount, player }), 9000).unref(); // after the winner's reveal
      }
      await A.saveJackpots(pools); pushPools();
      const win = E.round2(o.total + (jackpot ? jackpot.amount : 0));
      s.round = win>0 ? { pending:win, step:0, stake, nonce:s.nonce } : null;
      await A.saveUserState(uid, s);
      if(A.log) A.log(uid, { game:'royal-shine', type:'spin', nonce:s.nonce, stake, win, jackpot: jackpot && jackpot.name });
      return {
        grid:o.grid, stops:o.stops, wins:o.wins, expandedReels:o.expandedReels, lineWin:o.total, capped:o.capped,
        jackpot, win, round:roundView(s.round), fair:fairView(s), pools:jpPublic(), balance: await A.getBalance(uid)
      };
    });
  }

  async function double(uid, body){
    const color = body.color==='red' ? 'red' : body.color==='black' ? 'black' : null;
    if(!color) throw httpErr(400,'Pick red or black');
    return withLock(uid, async()=>{
      const s = await getState(uid); const r = s.round;
      if(!r || r.pending<=0) throw httpErr(409,'No win to double');
      if(r.step>=E.DOUBLE_MAX_STEPS || r.pending*2>E.MAX_PAYOUT) throw httpErr(409,'Double-up limit reached');
      const card = E.doubleCard(s.serverSeed, s.clientSeed, r.nonce, r.step);
      const won = card.color===color;
      if(A.log) A.log(uid, { game:'royal-shine', type:'double', nonce:r.nonce, step:r.step, amount:r.pending, won });
      if(won){ r.pending = E.round2(r.pending*2); r.step += 1; if(r.step>=E.DOUBLE_MAX_STEPS) await settle(uid, s, 'double-max'); }
      else { r.pending = 0; s.round = null; }
      await A.saveUserState(uid, s);
      return { card, won, round:roundView(s.round), collected: won && !s.round ? r.pending : 0, balance: await A.getBalance(uid) };
    });
  }

  async function collect(uid){
    return withLock(uid, async()=>{
      const s = await getState(uid); const amt = s.round ? s.round.pending : 0;
      await settle(uid, s, 'collect'); await A.saveUserState(uid, s);
      return { collected:amt, balance: await A.getBalance(uid) };
    });
  }

  async function setClientSeed(uid, body){
    const seed = String(body.clientSeed||'').trim().slice(0,64);
    if(!/^[\w\-]{1,64}$/.test(seed)) throw httpErr(400,'Client seed: letters, numbers, - and _ only (max 64)');
    return withLock(uid, async()=>{
      const s = await getState(uid);
      if(s.round) throw httpErr(409,'Finish or collect your open win first');
      s.clientSeed = seed; await A.saveUserState(uid, s); return { fair:fairView(s) };
    });
  }
  async function rotateSeed(uid){
    return withLock(uid, async()=>{
      const s = await getState(uid);
      if(s.round) throw httpErr(409,'Finish or collect your open win first');
      const previous = { serverSeed:s.serverSeed, serverSeedHash:E.sha256(s.serverSeed), clientSeed:s.clientSeed, lastNonce:s.nonce };
      s.serverSeed = E.newServerSeed(); s.nonce = 0; await A.saveUserState(uid, s);
      return { previous, fair:fairView(s) };
    });
  }

  // ---- HTTP plumbing ----
  function httpErr(status, message){ const e = new Error(message); e.status = status; return e; }
  function send(res, status, obj){ res.statusCode = status; res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store'); res.end(JSON.stringify(obj)); }
  function readBody(req){
    if(req.body && typeof req.body==='object') return Promise.resolve(req.body);
    return new Promise(ok=>{ let d=''; req.on('data',c=>{ d+=c; if(d.length>1e4) req.destroy(); }); req.on('end',()=>{ try{ ok(JSON.parse(d||'{}')); }catch(e){ ok({}); } }); });
  }

  async function handler(req, res, next){
    const path = (req.url||'/').split('?')[0].replace(/\/+$/,'') || '/';
    try{
      // public routes
      if(req.method==='GET' && path==='/config') return send(res,200,E.publicConfig());
      if(req.method==='GET' && path==='/jackpots'){ await loadPools(); return send(res,200,{ pools:jpPublic(), names:E.JP_NAMES }); }
      if(req.method==='GET' && path==='/jackpots/stream'){
        await loadPools();
        res.writeHead(200,{ 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache', Connection:'keep-alive', 'X-Accel-Buffering':'no' });
        res.write(`event: pools\ndata: ${JSON.stringify({ pools:jpPublic() })}\n\n`);
        sse.add(res); req.on('close',()=>sse.delete(res)); return;
      }
      // signed-in routes
      const uid = await A.getUserId(req);
      if(!uid) return send(res,401,{ error:'Log in to play' });
      if(req.method==='GET' && path==='/state'){
        await loadPools(); const s = await getState(uid);
        return send(res,200,{ round:roundView(s.round), fair:fairView(s), pools:jpPublic(), balance: await A.getBalance(uid) });
      }
      if(req.method!=='POST') return next ? next() : send(res,404,{ error:'Not found' });
      const body = await readBody(req);
      const routes = { '/spin':spin, '/double':double, '/collect':collect, '/fair/client-seed':setClientSeed, '/fair/rotate':rotateSeed };
      if(!routes[path]) return next ? next() : send(res,404,{ error:'Not found' });
      return send(res,200, await routes[path](uid, body));
    }catch(e){
      const status = e.status || (e.code==='INSUFFICIENT_FUNDS' ? 402 : 500);
      if(status===500) console.error('[royal-shine]', e);
      return send(res, status, { error: status===500 ? 'Server error' : e.message });
    }
  }

  return { handler, broadcast, getPools: async()=>{ await loadPools(); return jpPublic(); } };
}

module.exports = { createRoyalShine };
