'use strict';
// Royal Shine — game engine (server side). Pure functions, no I/O.
const crypto = require('crypto');

const PAY = {
  cherry:{3:3,4:10,5:30}, lemon:{3:3,4:10,5:30}, orange:{3:3,4:10,5:30}, plum:{3:3,4:10,5:30},
  bell:{3:8,4:40,5:100}, grape:{3:18,4:50,5:200}, melon:{3:18,4:50,5:200}, seven:{3:40,4:200,5:1000}
}; // × line stake (total stake / 10)
const GEM_PAY  = {3:4,4:20,5:100};  // × total stake, all reels
const STAR_PAY = {3:20};            // × total stake, reels 1/3/5
const LINES = [
  [1,1,1,1,1],[0,0,0,0,0],[2,2,2,2,2],[0,1,2,1,0],[2,1,0,1,2],
  [1,0,0,0,1],[1,2,2,2,1],[0,0,1,2,2],[2,2,1,0,0],[1,2,1,0,1]
];
const WEIGHTS = [
  {cherry:8,lemon:8,orange:8,plum:8,bell:6,grape:5,melon:5,seven:3,wild:0,gem:2,star:2},
  {cherry:8,lemon:8,orange:8,plum:8,bell:6,grape:5,melon:5,seven:3,wild:3,gem:2,star:0},
  {cherry:8,lemon:8,orange:8,plum:8,bell:6,grape:5,melon:5,seven:3,wild:3,gem:2,star:2},
  {cherry:8,lemon:8,orange:8,plum:8,bell:6,grape:5,melon:5,seven:3,wild:3,gem:2,star:0},
  {cherry:8,lemon:8,orange:8,plum:8,bell:6,grape:5,melon:5,seven:3,wild:0,gem:2,star:2}
];
const STRIP_SEED = 20261202;

// Site-wide and game limits
const STAKES = [0.10,0.20,0.50,1,2,5,10,20,50,100];   // CR, total for 10 lines
const MAX_WIN_X = 5000;          // × stake, line + scatter wins
const MAX_PAYOUT = 50000;        // CR, CrystalDrop site rule: cap on line+scatter wins and on double-up (jackpots are not capped)
const DOUBLE_MAX_STEPS = 5;

// Global jackpot (shared pools, in CR)
const JP_NAMES = ['QUARTZ','RUBY','SAPPHIRE','EMERALD'];
const JP_SEED  = [25, 100, 500, 2000];        // CR, value a pool restarts at
const JP_MAX   = [2500, 5000, 10000, 50000]; // CR, a pool never grows past this
const JP_SHARE = [0.4, 0.3, 0.2, 0.1];     // split of the contribution
const JP_CONTRIB = 0.015;                  // of every stake
const JP_TRIGGER_PER_CR = 1/22000;         // trigger chance per 1 CR staked
const JP_TRIGGER_MAX = 0.05;
const JP_ODDS = [0.62, 0.90, 0.985];       // cumulative tier odds

function buildStrips(seed = STRIP_SEED){
  let a = seed>>>0;
  const rnd = ()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296;};
  return WEIGHTS.map(w=>{ const s=[]; for(const k in w) for(let i=0;i<w[k];i++) s.push(k);
    const spaced=()=>{ const g=s.map((x,i)=>x==='gem'?i:-1).filter(i=>i>=0), L=s.length;   // max one diamond visible per reel
      return g.every((a,i)=>g.every((b,j)=>j<=i||Math.min(Math.abs(a-b),L-Math.abs(a-b))>=3)); };
    do{ for(let i=s.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[s[i],s[j]]=[s[j],s[i]];} }while(!spaced()); return s; });
}
const STRIPS = buildStrips();

const round2 = n => Math.round(n*100)/100;

// ---------- Provably fair floats ----------
// float i comes from HMAC_SHA256(serverSeed, `${clientSeed}:${nonce}:${tag}:${floor(i/8)}`), 4 bytes per float
function floats(serverSeed, clientSeed, nonce, tag, count){
  const out=[];
  for(let block=0; out.length<count; block++){
    const h = crypto.createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}:${tag}:${block}`).digest();
    for(let i=0;i<32 && out.length<count;i+=4) out.push(h[i]/256 + h[i+1]/65536 + h[i+2]/16777216 + h[i+3]/4294967296);
  }
  return out;
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const newServerSeed = () => crypto.randomBytes(32).toString('hex');

function gridFromFloats(f){
  const stops = STRIPS.map((strip,r)=>Math.floor(f[r]*strip.length));
  return { stops, grid: STRIPS.map((strip,r)=>[0,1,2].map(k=>strip[(stops[r]+k)%strip.length])) };
}

function lineWins(cols, lineStake){
  const wins=[];
  LINES.forEach((ln,li)=>{
    const cells = ln.map((row,reel)=>cols[reel][row]);
    const first = cells[0]; if(!PAY[first]) return;
    let n=1; while(n<5 && (cells[n]===first || cells[n]==='wild')) n++;
    const p = PAY[first][n];
    if(p) wins.push({type:'line', line:li, sym:first, count:n, amount:round2(p*lineStake), cells: ln.slice(0,n).map((row,reel)=>[reel,row])});
  });
  return wins;
}
function evaluate(grid, stake){
  const lineStake = stake/10;
  // A wild expands only if the expanded reel is part of a line win; the expanded wild covers the whole reel, scatters included.
  const hasWild = grid.map(c=>c.includes('wild'));
  const trial = lineWins(grid.map((c,r)=>hasWild[r]?['wild','wild','wild']:c), lineStake);
  const expandedReels = hasWild.map((h,r)=>h && trial.some(w=>w.count>r));
  const expanded = grid.map((c,r)=>expandedReels[r]?['wild','wild','wild']:c.slice());
  const wins = lineWins(expanded, lineStake);
  const at = sym=>{ const c=[]; grid.forEach((col,reel)=>{ if(expandedReels[reel]) return; col.forEach((s,row)=>{ if(s===sym) c.push([reel,row]); }); }); return c; };
  const gems=at('gem');  if(GEM_PAY[gems.length])  wins.push({type:'scatter',sym:'gem', count:gems.length, amount:round2(GEM_PAY[gems.length]*stake), cells:gems});
  const stars=at('star');if(STAR_PAY[stars.length])wins.push({type:'scatter',sym:'star',count:stars.length,amount:round2(STAR_PAY[stars.length]*stake),cells:stars});
  let total = wins.reduce((a,w)=>a+w.amount,0);
  const cap = Math.min(stake*MAX_WIN_X, MAX_PAYOUT);
  const capped = total > cap; if(capped) total = cap;
  return { expanded, expandedReels, wins, total: round2(total), capped };
}

const jackpotChance = stake => Math.min(stake*JP_TRIGGER_PER_CR, JP_TRIGGER_MAX);
// Add a stake's contribution; anything above a pool's maximum flows to the next pool up (Emerald → Quartz)
function contribute(pools, stake){
  for(let k=0;k<4;k++) pools[k] += stake*JP_CONTRIB*JP_SHARE[k];
  let carry=0;
  for(let step=0; step<8; step++){            // two rounds: Quartz → Ruby → Sapphire → Emerald → Quartz …
    const k=step%4; pools[k]+=carry; carry=0;
    if(pools[k]>JP_MAX[k]){ carry=pools[k]-JP_MAX[k]; pools[k]=JP_MAX[k]; }
  }
  return pools;                               // if every pool is full, the extra is simply not added
}
const pickTier = r => r<JP_ODDS[0]?0 : r<JP_ODDS[1]?1 : r<JP_ODDS[2]?2 : 3;

// Cosmetic reveal order for the pick screen: winner reaches 3 last, others at most 2
function vaultSequence(tier, f){
  let k=0; const next=()=>f[k++ % f.length];
  const seq=[tier,tier];
  [0,1,2,3].filter(i=>i!==tier).forEach(i=>{ const n=Math.floor(next()*3); for(let j=0;j<n;j++) seq.push(i); });
  for(let i=seq.length-1;i>0;i--){ const j=Math.floor(next()*(i+1)); [seq[i],seq[j]]=[seq[j],seq[i]]; }
  seq.push(tier); return seq;
}

// Full spin outcome from seeds. Jackpot amount is applied by the caller (pools are shared state).
function spinOutcome(serverSeed, clientSeed, nonce, stake){
  const f = floats(serverSeed, clientSeed, nonce, 'spin', 24);
  const { stops, grid } = gridFromFloats(f);
  const result = evaluate(grid, stake);
  const jackpotHit = f[5] < jackpotChance(stake);
  const tier = jackpotHit ? pickTier(f[6]) : null;
  return { stops, grid, ...result, jackpotHit, tier, vaultSeq: jackpotHit ? vaultSequence(tier, f.slice(7)) : null };
}

const SUITS = [['♥','red'],['♦','red'],['♣','black'],['♠','black']];
function doubleCard(serverSeed, clientSeed, nonce, step){
  const [f] = floats(serverSeed, clientSeed, nonce, 'double', 1);
  const s = SUITS[Math.floor(f*4)]; return { suit:s[0], color:s[1] };
}

const publicConfig = () => ({ PAY, GEM_PAY, STAR_PAY, LINES, STRIPS, STAKES, MAX_WIN_X, MAX_PAYOUT, DOUBLE_MAX_STEPS, JP_NAMES, JP_SEED, JP_MAX, JP_TRIGGER_PER_CR });

module.exports = {
  PAY, GEM_PAY, STAR_PAY, LINES, STRIPS, STAKES, MAX_WIN_X, MAX_PAYOUT, DOUBLE_MAX_STEPS,
  JP_NAMES, JP_SEED, JP_MAX, JP_SHARE, JP_CONTRIB, JP_TRIGGER_PER_CR, contribute,
  buildStrips, floats, sha256, newServerSeed, gridFromFloats, evaluate, jackpotChance, pickTier,
  spinOutcome, doubleCard, publicConfig, round2
};
