/*
 * Cfcbell's Gates — CrystalDrop Spinner engine
 * 6x5 "pay anywhere" grid, tumbles, multiplier shards, free spins with a
 * growing total multiplier, ante (x1.25) and feature buy (x100).
 *
 * Pure logic, no I/O. Works in Node (require) and in the browser (window.ShardStorm).
 * Give it an rng() that returns floats in [0,1). On the server, use
 * makeFairRng(serverSeed, clientSeed, nonce) so every round is provably fair.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ShardStorm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COLS = 6, ROWS = 5;
  const MIN_MATCH = 8;
  const MAX_WIN_X = 5000;          // round win cap, x stake
  const ANTE_COST = 1.25;          // ante costs 25% more, doubles scatter chance
  const BUY_COST = 100;            // feature buy price, x stake
  const FS_AWARD = 15, FS_RETRIGGER = 5;

  // Symbol ids 0-8 pay, 9 = scatter (Storm Crystal), 10 = multiplier shard
  const SYMBOLS = [
    { id: 0, key: 'sapphire', name: 'Sapphire',     pays: [0.25, 0.75, 2] },
    { id: 1, key: 'emerald',  name: 'Emerald',      pays: [0.4, 0.9, 4] },
    { id: 2, key: 'topaz',    name: 'Topaz',        pays: [0.5, 1, 5] },
    { id: 3, key: 'amethyst', name: 'Amethyst',     pays: [0.8, 1.2, 8] },
    { id: 4, key: 'ruby',     name: 'Ruby',         pays: [1, 1.5, 10] },
    { id: 5, key: 'key',      name: 'Vault Key',    pays: [1.5, 2, 12] },
    { id: 6, key: 'lantern',  name: 'Lantern',      pays: [2, 5, 15] },
    { id: 7, key: 'compass',  name: 'Compass',      pays: [2.5, 10, 25] },
    { id: 8, key: 'egg',      name: 'Dragon Egg',   pays: [10, 25, 50] },
  ];
  const SCATTER = 9, ORB = 10;
  const SCATTER_PAYS = { 4: 3, 5: 5, 6: 100 }; // 6 or more pays 100x

  // Symbol weights per cell (tuned with simulate.js)
  const WEIGHTS = {
    base: [215, 189, 172, 148, 122, 94, 79, 64, 37],
    free: [222, 194, 176, 149, 121, 92, 77, 62, 36],
  };
  const SCATTER_W = { base: 25, ante: 31, free: 14 }; // ante about 2.3x the free-spin chance
  const ORB_W     = { base: 5.5, free: 16 };

  // Multiplier shard values and their weights
  const ORB_VALUES  = [2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 50, 100, 250, 500];
  const ORB_WEIGHTS = [400, 260, 200, 150, 120, 90, 70, 45, 30, 20, 14, 6, 2.5, 0.6, 0.2];

  function pickWeighted(rng, weights) {
    let total = 0;
    for (let i = 0; i < weights.length; i++) total += weights[i];
    let r = rng() * total;
    for (let i = 0; i < weights.length; i++) { r -= weights[i]; if (r < 0) return i; }
    return weights.length - 1;
  }

  // noScatter: the reel (column) already holds a scatter — max 1 scatter per reel
  function drawCell(rng, mode, ante, cfg, noScatter) {
    const w = cfg.weights[mode].slice();
    w.push(noScatter ? 0 : (ante && mode === 'base' ? cfg.scatterW.ante : cfg.scatterW[mode]));
    w.push(cfg.orbW[mode]);
    const s = pickWeighted(rng, w);
    if (s === ORB) return { s, m: ORB_VALUES[pickWeighted(rng, cfg.orbWeights)] };
    return { s };
  }

  // grid[col][row], row 0 = top
  function newGrid(rng, mode, ante, cfg) {
    const g = [];
    for (let c = 0; c < COLS; c++) {
      g.push([]);
      let hasScatter = false;
      for (let r = 0; r < ROWS; r++) {
        const x = drawCell(rng, mode, ante, cfg, hasScatter);
        if (x.s === SCATTER) hasScatter = true;
        g[c].push(x);
      }
    }
    return g;
  }

  function cloneGrid(g) { return g.map(col => col.map(x => Object.assign({}, x))); }

  function payFor(symId, count) {
    const p = SYMBOLS[symId].pays;
    if (count >= 12) return p[2];
    if (count >= 10) return p[1];
    return p[0];
  }

  function countSymbol(g, s) {
    let n = 0;
    for (const col of g) for (const x of col) if (x.s === s) n++;
    return n;
  }

  function orbSum(g) {
    let t = 0;
    for (const col of g) for (const x of col) if (x.s === ORB) t += x.m;
    return t;
  }

  // Evaluate one screen: returns paying symbols and their win (x stake)
  function evaluate(g) {
    const counts = new Array(SYMBOLS.length).fill(0);
    for (const col of g) for (const x of col) if (x.s < SYMBOLS.length) counts[x.s]++;
    const wins = [];
    let total = 0;
    for (let s = 0; s < counts.length; s++) {
      if (counts[s] >= MIN_MATCH) {
        const w = payFor(s, counts[s]);
        wins.push({ symbol: s, count: counts[s], win: w });
        total += w;
      }
    }
    return { wins, total };
  }

  // Remove winners, drop the rest, refill from the top
  function tumble(g, winSyms, rng, mode, ante, cfg) {
    const ng = [];
    for (let c = 0; c < COLS; c++) {
      const kept = g[c].filter(x => !winSyms.has(x.s));
      const need = ROWS - kept.length;
      const fresh = [];
      let hasScatter = kept.some(x => x.s === SCATTER);
      for (let i = 0; i < need; i++) {
        const x = drawCell(rng, mode, ante, cfg, hasScatter);
        if (x.s === SCATTER) hasScatter = true;
        fresh.push(x);
      }
      ng.push(fresh.concat(kept));
    }
    return ng;
  }

  // Force n scatters onto a grid (feature buy trigger spin)
  // (one per reel)
  function forceScatters(g, n, rng) {
    const free = [];
    for (let c = 0; c < COLS; c++) if (!g[c].some(x => x.s === SCATTER)) free.push(c);
    let have = COLS - free.length;
    while (have < n && free.length) {
      const c = free.splice(Math.floor(rng() * free.length), 1)[0];
      g[c][Math.floor(rng() * ROWS)] = { s: SCATTER };
      have++;
    }
  }

  /*
   * One full spin with all its tumbles.
   * Returns { steps:[{grid, wins, win}], final grid, lineWin, orbTotal, scatters, scatterWin }
   * Win values are x stake, before multipliers.
   */
  function playSpin(rng, mode, ante, cfg, forcedScatters) {
    let g = newGrid(rng, mode, ante, cfg);
    if (forcedScatters) forceScatters(g, forcedScatters, rng);
    const steps = [];
    let lineWin = 0;
    for (let guard = 0; guard < 100; guard++) {
      const ev = evaluate(g);
      steps.push({ grid: cloneGrid(g), wins: ev.wins, win: ev.total });
      if (!ev.wins.length) break;
      lineWin += ev.total;
      g = tumble(g, new Set(ev.wins.map(w => w.symbol)), rng, mode, ante, cfg);
    }
    const scatters = countSymbol(g, SCATTER);
    const scatterWin = scatters >= 6 ? SCATTER_PAYS[6] : (SCATTER_PAYS[scatters] || 0);
    return { steps, lineWin, orbTotal: orbSum(g), scatters, scatterWin };
  }

  /*
   * Play a whole round. opts: { ante:boolean, buy:boolean, config? }
   * Result (all wins are x stake):
   * {
   *   cost,              // price of the round, x stake (1, 1.25 or 100)
   *   base,              // the paid spin
   *   freeSpins: [ { spin, totalMultiplier, win } ],
   *   totalX,            // round win, x stake, capped at MAX_WIN_X
   *   capped
   * }
   */
  function playRound(rng, opts) {
    opts = opts || {};
    const cfg = Object.assign({
      weights: WEIGHTS, scatterW: SCATTER_W, orbW: ORB_W, orbWeights: ORB_WEIGHTS,
    }, opts.config || {});
    const ante = !!opts.ante && !opts.buy;
    const cost = opts.buy ? BUY_COST : (ante ? ANTE_COST : 1);

    let forced = 0;
    if (opts.buy) forced = [4, 4, 4, 4, 4, 4, 4, 5, 5, 6][Math.floor(rng() * 10)];
    const base = playSpin(rng, 'base', ante, cfg, forced);
    let baseWin = base.lineWin;
    if (baseWin > 0 && base.orbTotal > 0) baseWin *= base.orbTotal;
    baseWin += base.scatterWin;
    base.win = baseWin;

    let total = baseWin;
    const freeSpins = [];
    let capped = false;
    if (base.scatters >= 4) {
      let left = FS_AWARD, totalMult = 0;
      while (left > 0) {
        left--;
        const sp = playSpin(rng, 'free', false, cfg, 0);
        if (sp.lineWin > 0 && sp.orbTotal > 0) totalMult += sp.orbTotal;
        let w = sp.lineWin * (sp.lineWin > 0 && totalMult > 0 ? totalMult : 1);
        // in free spins, 3+ scatters retrigger; they still pay their scatter prize for 4+
        w += sp.scatterWin;
        let retrigger = 0;
        if (sp.scatters >= 3) { left += FS_RETRIGGER; retrigger = FS_RETRIGGER; }
        total += w;
        freeSpins.push({ spin: sp, totalMultiplier: totalMult, win: w, retrigger, spinsLeft: left });
        if (total >= MAX_WIN_X) { capped = true; break; }
      }
    }
    if (total >= MAX_WIN_X) { total = MAX_WIN_X; capped = true; }
    return { cost, ante, buy: !!opts.buy, base, freeSpins, totalX: Math.round(total * 100) / 100, capped };
  }

  /* ---------- provably fair RNG (Node only) ----------
   * HMAC_SHA256(serverSeed, `${clientSeed}:${nonce}:${cursor}`) -> 8 floats per hash.
   * Publish sha256(serverSeed) before play; reveal serverSeed after rotation.
   */
  function makeFairRng(serverSeed, clientSeed, nonce) {
    const crypto = require('crypto');
    let cursor = 0, buf = null, pos = 32;
    return function () {
      if (pos >= 32) {
        buf = crypto.createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}:${cursor++}`).digest();
        pos = 0;
      }
      const v = buf.readUInt32BE(pos) / 4294967296;
      pos += 4;
      return v;
    };
  }

  return {
    COLS, ROWS, MIN_MATCH, MAX_WIN_X, ANTE_COST, BUY_COST, FS_AWARD, FS_RETRIGGER,
    SYMBOLS, SCATTER, ORB, SCATTER_PAYS, ORB_VALUES, ORB_WEIGHTS,
    WEIGHTS, SCATTER_W, ORB_W,
    playRound, makeFairRng,
  };
});
