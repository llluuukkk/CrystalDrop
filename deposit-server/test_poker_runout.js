// all-in run-out: cards are shown first, the rest is dealt slowly, equity is reported
const assert = require('assert'); const { Table } = require('./poker_engine');
let seed = 1; const rng = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const t = new Table({ sb: 10, bb: 20, seats: 6, rakePct: 0, rakeCap: 0, gapMs: 100, runMs: 1000, rng });
t.sit(0, 'a', 'A', 2000); t.sit(1, 'b', 'B', 2000); let now = 1000; t.startHand(now);
// heads up: button/SB acts first; shove and call
let guard = 0; while (t.live && !t.runout && guard++ < 10) { const u = t.seats[t.actor].uid; const o = t.view(u, now).opts; t.act(u, o.toCall > 0 ? (t.seats[t.actor].stack <= o.toCall ? 'call' : 'allin') : 'allin', 0, now); }
assert(t.runout, 'run-out started'); assert.strictEqual(t.board.length, 0);
let v = t.view('a', now); assert(v.runout && v.seats[1].hole[0] !== '??', 'opponent cards face up'); assert(v.seats.every(s => !s || typeof s.eq === 'number'), 'equity shown');
const sum = v.seats.filter(Boolean).reduce((a, s) => a + s.eq, 0); assert(sum >= 99 && sum <= 101, 'equity adds up ' + sum);
assert.strictEqual(t.tick(now + 500), false); assert.strictEqual(t.board.length, 0, 'not dealt yet');
now += 1000; t.tick(now); assert.strictEqual(t.board.length, 3, 'flop'); assert(t.live);
now += 1000; t.tick(now); assert.strictEqual(t.board.length, 3, 'turn waits for the flop to finish turning'); now += 700; t.tick(now); assert.strictEqual(t.board.length, 4, 'turn');
now += 1250; t.tick(now); assert.strictEqual(t.board.length, 5, 'river'); assert(t.live, 'still live after river'); assert.throws(() => t.leave('a', now), /finishing/);
now += 1000; t.tick(now); assert(t.live, 'river is shown a bit longer'); now += 600; t.tick(now); assert(!t.live, 'finished'); assert.strictEqual(t.last.type, 'showdown');
assert.strictEqual(t.seats[0].stack + t.seats[1].stack, 4000, 'chips conserved');
console.log('runout test passed');
