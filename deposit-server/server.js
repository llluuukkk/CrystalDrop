// CrystalDrop deposit server — zero dependencies (Node 22+). Creates crypto payments through NOWPayments,
// receives their signed webhooks, and records every credit exactly once in SQLite.
//   node --no-warnings server.js          (reads .env or environment variables, see .env.example)
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const { DatabaseSync } = require('node:sqlite');

// ---- config (.env file is optional) ----
try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch (e) {}
const E = process.env;
const cfg = {
  port: +E.PORT || 8788,
  provider: E.PROVIDER || (E.NOWPAYMENTS_API_KEY ? 'nowpayments' : 'mock'),     // 'nowpayments' | 'paygate' | 'mock'
  pgSecret: E.PAYGATE_SECRET || E.ADMIN_TOKEN || '',                             // signs the callback URL we give PayGate.to (their crypto callbacks carry no signature)
  pgAddr: { btc: E.PAYGATE_ADDR_BTC || '', sol: E.PAYGATE_ADDR_SOL || '', evm: E.PAYGATE_ADDR_EVM || '' },   // YOUR wallets: PayGate forwards every payment straight to them
  apiKey: E.NOWPAYMENTS_API_KEY || '', ipnSecret: E.NOWPAYMENTS_IPN_SECRET || '',
  publicUrl: (E.PUBLIC_URL || '').replace(/\/$/, ''),                            // https://api.yoursite.com  (where NOWPayments can reach /webhook)
  allowOrigin: E.ALLOWED_ORIGIN || '*',                                          // set to your site, e.g. https://crystaldrop.gg
  adminToken: E.ADMIN_TOKEN || '',
  min: +E.DEPOSIT_MIN || 2, max: +E.DEPOSIT_MAX || 10000,                      // CR (1 CR = 1 USD)
  ttlMin: +E.DEPOSIT_TTL_MIN || 30,
  db: E.DB_FILE || path.join(__dirname, 'deposits.db'),
  sandbox: E.NOWPAYMENTS_SANDBOX === '1',
  siteUrl: (E.SITE_URL || '').replace(/\/$/, ''),                                 // where players land after Steam login, e.g. https://crystaldrop.gg
  steamKey: E.STEAM_API_KEY || '',                                              // optional: lets us show the Steam profile name
  sessionDays: +E.SESSION_DAYS || 30,
  skins: E.SKIN_PROVIDER || (E.BOT_TOKEN ? 'bot' : ((E.PROVIDER || (E.NOWPAYMENTS_API_KEY ? 'nowpayments' : 'mock')) === 'mock' ? 'mock' : 'off')),   // CS2 skin deposits: 'bot' (our own Steam trade bot) | 'mock' (demo trades) | 'off'
  botToken: E.BOT_TOKEN || '',                                                    // shared secret between this server and the bot worker (bot.js)
  skinInstantMax: E.SKIN_INSTANT_MAX !== undefined && E.SKIN_INSTANT_MAX !== '' ? Math.max(0, +E.SKIN_INSTANT_MAX) : 100,   // CR a player may get instantly from skins (per player, per hold window); anything above is held
  skinHoldDays: E.SKIN_HOLD_DAYS !== undefined && E.SKIN_HOLD_DAYS !== '' ? Math.max(0, +E.SKIN_HOLD_DAYS) : 7,   // Steam can reverse a trade for about this long
  skinRate: Math.min(1, Math.max(0.5, +E.SKIN_RATE || 0.9)),
  skinRateRust: Math.min(1, Math.max(0.3, +E.SKIN_RATE_RUST || 0.995)),            // Rust skins are thinner on the market: same 99.5% as CS2 by default
  rust: E.SKIN_RUST !== '0',                                                      // set SKIN_RUST=0 to switch Rust deposits off                    // CR credited per $1 of skin market value
  skinTtlMin: +E.SKIN_TTL_MIN || 15, skinMaxItems: +E.SKIN_MAX_ITEMS || 30, skinBot: E.SKIN_BOT_NAME || 'CrystalDropBot',
  email: { provider: E.EMAIL_PROVIDER || (E.RESEND_API_KEY ? 'resend' : 'console'), resendKey: E.RESEND_API_KEY || '', from: E.EMAIL_FROM || 'CrystalDrop <no-reply@example.com>' },
};
// coin + network (as the page sends them) -> NOWPayments pay_currency code. Verify against GET /v1/currencies for your account.
const COINS = {   // deposits. code = NOWPayments pay_currency; pg = PayGate.to ticker, a = which of YOUR wallets it pays into, cg/bn = price sources, pc = confirmations PayGate waits for
  'SOL|Solana': { code: 'sol', conf: 32, pg: 'sol/sol', a: 'sol', cg: 'solana', bn: 'SOLUSDT', sym: 'SOL', kr: 'SOLUSD', pc: 1, dec: 6 },
  'BTC|Bitcoin': { code: 'btc', conf: 2, pg: 'btc', a: 'btc', cg: 'bitcoin', bn: 'BTCUSDT', sym: 'BTC', kr: 'XBTUSD', pc: 2, dec: 8 },
  'ETH|Ethereum (ERC-20)': { code: 'eth', conf: 12, pg: 'eth', a: 'evm', cg: 'ethereum', bn: 'ETHUSDT', sym: 'ETH', kr: 'ETHUSD', pc: 12, dec: 8 },
  'USDT|Ethereum (ERC-20)': { code: 'usdterc20', conf: 12, pg: 'erc20/usdt', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDC|Ethereum (ERC-20)': { code: 'usdc', conf: 12, pg: 'erc20/usdc', a: 'evm', stable: 1, pc: 12, dec: 6 },
  // more EVM chains: PayGate pays them all into the same PAYGATE_ADDR_EVM address (same 0x... address on every chain)
  'ETH|Base': { code: 'ethbase', conf: 12, pg: 'base/eth', a: 'evm', cg: 'ethereum', bn: 'ETHUSDT', sym: 'ETH', kr: 'ETHUSD', pc: 12, dec: 8 },
  'BNB|BNB Chain': { code: 'bnbbsc', conf: 15, pg: 'bep20/bnb', a: 'evm', cg: 'binancecoin', bn: 'BNBUSDT', sym: 'BNB', kr: 'BNBUSD', pc: 15, dec: 6 },
  'POL|Polygon': { code: 'pol', conf: 30, pg: 'polygon/pol', a: 'evm', cg: 'polygon-ecosystem-token', bn: 'POLUSDT', sym: 'POL', kr: 'POLUSD', pc: 30, dec: 4 },
  'USDT|BNB Chain': { code: 'usdtbsc', conf: 15, pg: 'bep20/usdt', a: 'evm', stable: 1, pc: 15, dec: 6 },
  'USDC|BNB Chain': { code: 'usdcbsc', conf: 15, pg: 'bep20/usdc', a: 'evm', stable: 1, pc: 15, dec: 6 },
  'USDT|Polygon': { code: 'usdtmatic', conf: 30, pg: 'polygon/usdt', a: 'evm', stable: 1, pc: 30, dec: 6 },
  'USDC|Polygon': { code: 'usdcmatic', conf: 30, pg: 'polygon/usdc', a: 'evm', stable: 1, pc: 30, dec: 6 },
  'USDT|Base': { code: 'usdtbase', conf: 12, pg: 'base/usdt', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDC|Base': { code: 'usdcbase', conf: 12, pg: 'base/usdc', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDT|Arbitrum': { code: 'usdtarb', conf: 12, pg: 'arbitrum/usdt0', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDC|Arbitrum': { code: 'usdcarb', conf: 12, pg: 'arbitrum/usdc', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDT|Optimism': { code: 'usdtop', conf: 12, pg: 'optimism/usdt', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDC|Optimism': { code: 'usdcop', conf: 12, pg: 'optimism/usdc', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDT|Avalanche': { code: 'usdtavax', conf: 12, pg: 'avax-c/usdt', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDC|Avalanche': { code: 'usdcavax', conf: 12, pg: 'avax-c/usdc', a: 'evm', stable: 1, pc: 12, dec: 6 },
  'USDT|Solana': { code: 'usdtsol', conf: 32, pg: 'sol/usdt', a: 'sol', stable: 1, pc: 32, dec: 6 },
  'USDC|Solana': { code: 'usdcsol', conf: 32, pg: 'sol/usdc', a: 'sol', stable: 1, pc: 32, dec: 6 },
};
if (cfg.provider === 'nowpayments' && (!cfg.apiKey || !cfg.ipnSecret || !cfg.publicUrl)) { console.error('NOWPAYMENTS_API_KEY, NOWPAYMENTS_IPN_SECRET and PUBLIC_URL are required for the nowpayments provider.'); process.exit(1); }
if (cfg.provider === 'paygate' && (!cfg.publicUrl || !cfg.pgSecret || !Object.values(cfg.pgAddr).some(Boolean))) { console.error('PROVIDER=paygate needs PUBLIC_URL, PAYGATE_SECRET (or ADMIN_TOKEN) and at least one of PAYGATE_ADDR_BTC / PAYGATE_ADDR_SOL / PAYGATE_ADDR_EVM'); process.exit(1); }

// ---- database ----
const db = new DatabaseSync(cfg.db);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS deposits (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, coin TEXT, network TEXT, amount_cr REAL NOT NULL, crypto_amount REAL, rate REAL,
  address TEXT, memo TEXT, provider TEXT, provider_id TEXT UNIQUE, status TEXT NOT NULL, confirmations INTEGER DEFAULT 0, required INTEGER, txid TEXT,
  created_at INTEGER, expires_at INTEGER, credited_at INTEGER, raw_status TEXT);
CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, amount REAL NOT NULL, reason TEXT, ref TEXT UNIQUE, created_at INTEGER);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, pass_salt TEXT, pass_hash TEXT, steam_id TEXT UNIQUE, name TEXT, created_at INTEGER, email_verified INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS email_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS login_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, deposit_id TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, text TEXT NOT NULL, ts INTEGER);
CREATE TABLE IF NOT EXISTS mutes (user_id TEXT PRIMARY KEY, until INTEGER);
CREATE TABLE IF NOT EXISTS feed (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, game TEXT, stake REAL, mult REAL, payout REAL, ts INTEGER);
CREATE TABLE IF NOT EXISTS tips (id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT NOT NULL, to_id TEXT NOT NULL, from_name TEXT, amount REAL NOT NULL, ts INTEGER, claimed INTEGER DEFAULT 0);`);
const q = {
  ins: db.prepare('INSERT INTO deposits (id,user_id,coin,network,amount_cr,crypto_amount,rate,address,memo,provider,provider_id,status,required,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
  get: db.prepare('SELECT * FROM deposits WHERE id=?'), byProv: db.prepare('SELECT * FROM deposits WHERE provider_id=?'),
  upd: db.prepare('UPDATE deposits SET status=?, confirmations=?, txid=COALESCE(?,txid), raw_status=? WHERE id=?'),
  credit: db.prepare('INSERT OR IGNORE INTO ledger (user_id,amount,reason,ref,created_at) VALUES (?,?,?,?,?)'),
  mark: db.prepare("UPDATE deposits SET status='credited', credited_at=? WHERE id=?"),
  bal: db.prepare('SELECT COALESCE(SUM(amount),0) AS b FROM ledger WHERE user_id=?'),
  ev: db.prepare('INSERT INTO events (at,deposit_id,note) VALUES (?,?,?)'),
};
try { db.exec('ALTER TABLE users ADD COLUMN referred_by TEXT'); } catch (e) {}
// balances now live here, in whole cents: bal_c (CR), pool_c (skins staked to play), vault_c, lock_c (CR bought but not yet wagered)
let _fresh = false; for (const c of ['bal_c', 'pool_c', 'vault_c', 'lock_c']) { try { db.exec('ALTER TABLE users ADD COLUMN ' + c + ' INTEGER NOT NULL DEFAULT 0'); if (c === 'bal_c') _fresh = true; } catch (e) {} }
if (_fresh) db.exec('UPDATE users SET bal_c = CAST(ROUND((SELECT COALESCE(SUM(amount),0) FROM ledger WHERE ledger.user_id = users.id) * 100) AS INTEGER)');
try { db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0'); } catch (e) {}
db.exec(`CREATE TABLE IF NOT EXISTS withdrawals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, coin TEXT, network TEXT, address TEXT NOT NULL, amount_c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', txid TEXT, note TEXT, created_at INTEGER, done_at INTEGER);
CREATE INDEX IF NOT EXISTS wd_u ON withdrawals(user_id, created_at); CREATE INDEX IF NOT EXISTS wd_s ON withdrawals(status, created_at);`);
try { db.exec('ALTER TABLE deposits ADD COLUMN items TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE deposits ADD COLUMN open INTEGER DEFAULT 0'); } catch (e) {}      // 1 = open-amount deposit: credited for whatever is actually sent
try { db.exec('ALTER TABLE deposits ADD COLUMN trade_url TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE deposits ADD COLUMN hold_until INTEGER'); } catch (e) {}     // skin deposits above the instant limit: credited when this time passes
db.exec(`CREATE TABLE IF NOT EXISTS bot_jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, user_id TEXT, payload TEXT, status TEXT NOT NULL DEFAULT 'queued', result TEXT, created_at INTEGER, done_at INTEGER);
CREATE INDEX IF NOT EXISTS bj_s ON bot_jobs(status, created_at);`);
try { db.exec('ALTER TABLE users ADD COLUMN name_set INTEGER DEFAULT 1'); } catch (e) {}      // 0 = Steam player still has to choose a name
const NAME_RE = /^[A-Za-z0-9]{3,15}$/;                                                          // display names: 3 to 15 letters and numbers only
const TRADE_URL = /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=\d{1,10}&token=[A-Za-z0-9_-]{8}$/;
const NAME_MSG = 'username must be 3 to 15 letters or numbers (no spaces, symbols or emojis)';
const nameBad = (() => { const sq = s => s.replace(/(.)\1+/g, '$1');
  const SUB = 'fuck shit bitch cunt pussy whore slut bastard nigger nigga faggot retard rapist hitler nazi penis vagina asshole wank twat porn molest pedophil paedophil jizz blowjob handjob dildo cumshot chink tranny dick boob killyourself motherfuck bukkake anus'.split(' ').map(sq);
  const EXACT = 'cock ass arse anal tit tits sex rape coon kkk cum spic gook dyke fag fags nig kike pedo kys hoe'.split(' ').map(sq);
  const RES_SUB = 'crystaldrop admin moderator official'.split(' ').map(sq), RES_EXACT = 'support staff owner system mod security helpdesk dev'.split(' ').map(sq);
  return n => { const low = n.toLowerCase(), outs = new Set();
    for (const one of ['i', 'l']) { const t = low.replace(/0/g, 'o').replace(/1/g, one).replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/8/g, 'b').replace(/9/g, 'g'); outs.add(sq(t)); }
    for (const t of outs) { const bare = t.replace(/[0-9]/g, '');
      if (SUB.some(w => t.includes(w)) || RES_SUB.some(w => t.includes(w))) return true;
      if (EXACT.some(w => bare === w) || RES_EXACT.some(w => bare === w)) return true; }
    return false; }; })();
const NAME_BAD_MSG = 'that username is not allowed, please choose another';      // older databases
const log = (id, note) => { q.ev.run(Date.now(), id, String(note).slice(0, 300)); };

// Credit exactly once: ledger.ref is UNIQUE, so a replayed webhook can't double-pay. Both statements run in one transaction.
function creditDeposit(d) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = q.credit.run(d.user_id, d.amount_cr, (d.coin === 'CS2' ? 'skin deposit' : 'crypto deposit ' + d.coin), 'dep:' + d.id, Date.now()); if (r.changes) { q.mark.run(Date.now(), d.id); const c = Math.round(d.amount_cr * 100); db.prepare('UPDATE users SET bal_c = bal_c + ?, lock_c = lock_c + ? WHERE id=?').run(c, c, d.user_id); } db.exec('COMMIT'); return !!r.changes; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
// unpaid addresses are not "pending" for ever: once their window (plus a grace for late payments) has passed they are marked expired
const sweepDeposits = () => { try { db.prepare("UPDATE deposits SET status='expired' WHERE status='pending' AND provider!='skins' AND expires_at < ?").run(Date.now() - 6 * 3600e3);
  db.prepare("UPDATE deposits SET status='expired' WHERE status='pending' AND provider='skins' AND expires_at < ?").run(Date.now() - 30 * 60e3);     // an offer the player never accepted (small grace: the bot may still be mid-accept)
  db.prepare("UPDATE bot_jobs SET status='failed', result='{\"error\":\"timed out\"}', done_at=? WHERE type='inventory' AND status IN ('queued','taken') AND created_at < ?").run(Date.now(), Date.now() - 3 * 60e3);
  db.prepare("DELETE FROM bot_jobs WHERE created_at < ?").run(Date.now() - 2 * 86400e3); } catch (e) {} };
sweepDeposits(); setInterval(sweepDeposits, 10 * 60000).unref();
const POLLED = new Map();
const MAP = { waiting: 'pending', confirming: 'confirming', confirmed: 'confirming', sending: 'confirming', partially_paid: 'partial', finished: 'credited', expired: 'expired', failed: 'expired', refunded: 'expired' };
function applyStatus(d, raw, txid, paidCR) {
  const st = MAP[raw] || 'pending';
  if (d.status === 'credited') return d.status;                                // final
  if (st === 'credited' && d.open && paidCR > 0) {                              // open deposit: credit what was really received (rounded down to the cent, capped)
    const amt = Math.min(cfg.max, Math.floor(paidCR * 100) / 100);
    if (!(amt >= cfg.min)) { q.upd.run('partial', d.confirmations, txid || null, raw, d.id); log(d.id, 'PAYMENT BELOW MINIMUM (' + paidCR + ' CR) — needs manual review'); return 'partial'; }
    db.prepare('UPDATE deposits SET amount_cr=? WHERE id=?').run(amt, d.id); d = { ...d, amount_cr: amt };
  }
  if (st === 'credited') { q.upd.run('credited', d.required, txid || null, raw, d.id); creditDeposit({ ...d }); log(d.id, 'credited ' + d.amount_cr + ' CR'); return 'credited'; }
  q.upd.run(st, st === 'confirming' ? Math.max(d.confirmations, 1) : d.confirmations, txid || null, raw, d.id); if (st === 'partial') log(d.id, 'PARTIAL PAYMENT — needs manual review'); return st;
}

// ---------- own Steam trade bot (bot.js runs as a separate worker and talks to the /bot/* routes below) ----------
let botSeen = 0;
const botOnline = () => Date.now() - botSeen < 45000;
const botAuth = req => { const a = String(req.headers.authorization || ''), w = 'Bearer ' + cfg.botToken; return !!cfg.botToken && a.length === w.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(w)); };
const jsonOr = (t, d) => { try { return JSON.parse(t); } catch (e) { return d; } };
const APPS = { cs2: 730, rust: 252490 }, gameOf = d => (d && d.network === 'Rust' ? 'rust' : 'cs2'), rateOf = g => g === 'rust' ? cfg.skinRateRust : cfg.skinRate;
const SPC = {};                                                    // Skinport market prices (USD), refreshed every 15 min; the player's browser is never trusted for prices
async function skinPrices(game = 'cs2') {
  const SP = SPC[game] || (SPC[game] = { at: 0, map: null });
  if (SP.map && Date.now() - SP.at < 15 * 60e3) return SP.map;
  try {
    const r = await fetch('https://api.skinport.com/v1/items?app_id=' + APPS[game] + '&currency=USD', { headers: { 'Accept-Encoding': 'br, gzip', Accept: 'application/json', 'User-Agent': 'CrystalDrop/1.0' }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const arr = await r.json(), m = new Map();
    for (const it of Array.isArray(arr) ? arr : []) { const lo = +it.min_price, med = +it.median_price; if (!(lo > 0) || !it.market_hash_name) continue; m.set(it.market_hash_name, +(med > 0 ? Math.min(lo, med) : lo).toFixed(2)); }   // cheapest listing, never above the median: an item nobody lists is not priced at all
    if (m.size < (game === 'rust' ? 20 : 50)) throw new Error('price list too small (' + m.size + ')');
    SP.at = Date.now(); SP.map = m;
  } catch (e) { log(null, 'skinport prices failed (' + game + '): ' + e.message); }
  return SP.map && Date.now() - SP.at < 6 * 3600e3 ? SP.map : null;
}
const steamId64 = tu => { const m = String(tu).match(/partner=(\d{1,10})/); return m ? String(BigInt(m[1]) + 76561197960265728n) : null; };
// the bot reports what it really received; value it ourselves, then credit instantly (inside the player's instant allowance) or hold it
function finishSkin(d, got, oid) {
  if (['credited', 'held'].includes(d.status)) return d.status;
  const items = (Array.isArray(got) ? got : []).map(x => ({ assetid: String(x.assetid || ''), name: String(x.name || '').slice(0, 120), price: +x.price || 0 }));
  const value = +items.reduce((a, x) => a + x.price, 0).toFixed(2), credit = Math.floor(+(value * rateOf(gameOf(d)) * 100).toFixed(6)) / 100;
  if (!items.length || !(credit > 0)) { q.upd.run('expired', d.confirmations, null, 'accepted but nothing creditable', d.id); log(d.id, 'ACCEPTED BUT NOTHING CREDITABLE — check the bot inventory'); return 'expired'; }
  const used = db.prepare("SELECT COALESCE(SUM(amount_cr),0) s FROM deposits WHERE user_id=? AND provider='skins' AND status IN ('credited','held') AND (hold_until IS NULL OR status='held') AND created_at > ?").get(d.user_id, Date.now() - cfg.skinHoldDays * 86400e3).s;
  db.prepare('UPDATE deposits SET amount_cr=?, items=?, crypto_amount=? WHERE id=?').run(credit, JSON.stringify(items), items.length, d.id); d = { ...d, amount_cr: credit };
  if (cfg.skinHoldDays <= 0 || used + credit <= cfg.skinInstantMax) { q.upd.run('credited', 1, null, 'accepted' + (oid ? ':' + oid : ''), d.id); creditDeposit(d); log(d.id, 'skin deposit credited instantly ' + credit + ' CR (value ' + value + ')'); return 'credited'; }
  const until = Date.now() + cfg.skinHoldDays * 86400e3;
  db.prepare("UPDATE deposits SET status='held', hold_until=?, raw_status=?, confirmations=1 WHERE id=?").run(until, 'accepted' + (oid ? ':' + oid : ''), d.id); log(d.id, 'skin deposit HELD until ' + new Date(until).toISOString() + ' (' + credit + ' CR, instant allowance used ' + used + ')'); return 'held';
}
const releaseHolds = () => { try { for (const d of db.prepare("SELECT * FROM deposits WHERE status='held' AND hold_until <= ?").all(Date.now())) { q.upd.run('credited', 1, null, 'hold released', d.id); creditDeposit(d); log(d.id, 'hold over, credited ' + d.amount_cr + ' CR'); } } catch (e) { console.error('releaseHolds', e.message); } };
releaseHolds(); setInterval(releaseHolds, 60000).unref();
// Steam rolled the trade back (or an admin reversed it): a held deposit is cancelled, a credited one is taken back out of the balance
function reverseSkin(d, why) {
  if (d.provider !== 'skins' || !['held', 'credited'].includes(d.status)) return d.status;
  if (d.status === 'held') { q.upd.run('expired', d.confirmations, null, 'reversed', d.id); db.prepare('UPDATE deposits SET hold_until=NULL WHERE id=?').run(d.id); log(d.id, 'REVERSED while held (' + why + ')'); return 'expired'; }
  const c = Math.round(d.amount_cr * 100);
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = q.credit.run(d.user_id, -d.amount_cr, 'skin deposit reversed', 'rev:' + d.id, Date.now());
    if (r.changes) { const u = db.prepare('SELECT bal_c, lock_c FROM users WHERE id=?').get(d.user_id) || { bal_c: 0, lock_c: 0 }, take = Math.min(c, Math.max(0, u.bal_c)); db.prepare('UPDATE users SET bal_c = bal_c - ?, lock_c = MAX(0, lock_c - ?) WHERE id=?').run(take, c, d.user_id); db.prepare("UPDATE deposits SET status='expired', raw_status='reversed' WHERE id=?").run(d.id); log(d.id, 'REVERSED after credit (' + why + '): took back ' + (take / 100) + ' of ' + d.amount_cr + ' CR' + (take < c ? ' — SHORTFALL ' + ((c - take) / 100) + ' CR, the player had already spent it' : '')); }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return 'expired';
}


// ---------- skin withdrawals: CR -> skins from our own Steam inventory (skins only, nothing else can be withdrawn) ----------
Object.assign(cfg, {
  skinWd: E.SKIN_WD !== '0',                                                                       // SKIN_WD=0 switches skin withdrawals off
  skinWdMarkup: Math.min(1.5, Math.max(1, +E.SKIN_WD_MARKUP || 1.02)),                             // a skin costs its market price x this
  skinWdAuto: E.SKIN_WD_AUTO !== undefined && E.SKIN_WD_AUTO !== '' ? Math.max(0, +E.SKIN_WD_AUTO) : 300,   // withdrawals above this many CR wait for your approval in the admin panel
  skinWdDay: E.SKIN_WD_DAY !== undefined && E.SKIN_WD_DAY !== '' ? Math.max(0, +E.SKIN_WD_DAY) : 1000,      // CR a player may withdraw per 24 h
  skinWdMaxPrice: E.SKIN_WD_MAX_PRICE !== undefined && E.SKIN_WD_MAX_PRICE !== '' ? Math.max(1, +E.SKIN_WD_MAX_PRICE) : 5000,   // skins worth more than this (USD) are never offered for withdrawal
  skinWdMaxItems: Math.min(30, Math.max(1, +E.SKIN_WD_MAX_ITEMS || 10)),
  skinWdBuyDays: Math.max(1, +E.SKIN_WD_BUY_DAYS || 10),                                           // a skin we have to buy first: refunded if it is not in stock after this many days
});
db.exec(`CREATE TABLE IF NOT EXISTS skin_wd (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, game TEXT, trade_url TEXT, items TEXT, cost_c INTEGER NOT NULL, status TEXT NOT NULL, code TEXT, offer_id TEXT, note TEXT, created_at INTEGER, done_at INTEGER);
CREATE INDEX IF NOT EXISTS swd_u ON skin_wd(user_id, created_at); CREATE INDEX IF NOT EXISTS swd_s ON skin_wd(status, created_at);`);
const STOCK = {};                                                                                   // what the bot's inventory holds right now, per game (refreshed by a 'stock' job)
const wdCostC = price => Math.ceil(+(price * cfg.skinWdMarkup * 100).toFixed(6));
const wdReserved = game => { const r = new Set(), S = STOCK[game];                               // skins in open withdrawals, and ones handed over since the last inventory scan (they may still show in it)
  for (const w of db.prepare("SELECT items FROM skin_wd WHERE game=? AND (status IN ('review','checking','buying','queued','sent','stuck') OR (status='completed' AND done_at > ?))").all(game, S ? S.at : 0)) for (const i of jsonOr(w.items, [])) if (i.assetid) r.add(String(i.assetid)); return r; };
const wdOn = () => cfg.skinWd && cfg.skins === 'bot';
const wdWithdrawable = uid => { const u = db.prepare('SELECT bal_c, lock_c FROM users WHERE id=?').get(uid) || { bal_c: 0, lock_c: 0 }; return Math.max(0, u.bal_c - u.lock_c); };   // CR you bought must be played through once first
function wdEnsureStock(game) {
  const S = STOCK[game]; if (S && Date.now() - S.at < 120e3) return; if (!botOnline()) return;
  if (db.prepare("SELECT 1 FROM bot_jobs WHERE type='stock' AND status IN ('queued','taken') AND created_at > ? AND payload LIKE ?").get(Date.now() - 90e3, '%"game":"' + game + '"%')) return;
  db.prepare("INSERT INTO bot_jobs (id,type,user_id,payload,status,created_at) VALUES (?,?,?,?,'queued',?)").run('stk_' + crypto.randomBytes(6).toString('hex'), 'stock', null, JSON.stringify({ game, appid: APPS[game] }), Date.now());
}
function wdQueueJob(w) {
  const it = jsonOr(w.items, []);
  db.prepare("INSERT INTO bot_jobs (id,type,user_id,payload,status,created_at) VALUES (?,?,?,?,'queued',?)").run('give_' + crypto.randomBytes(6).toString('hex'), 'give', w.user_id, JSON.stringify({ wd: w.id, code: w.code, game: w.game, appid: APPS[w.game], steamid: steamId64(w.trade_url), tradeUrl: w.trade_url, assetids: it.map(i => String(i.assetid)), message: 'CrystalDrop withdrawal ' + w.code }), Date.now());
}
function wdRefund(id, note) {                                                                      // gives the CR back, exactly once (ledger ref is unique)
  db.exec('BEGIN IMMEDIATE');
  try { const w = db.prepare('SELECT * FROM skin_wd WHERE id=?').get(id); let done = false;
    if (w && ['review', 'checking', 'buying', 'queued', 'sent', 'stuck'].includes(w.status)) {
      db.prepare("UPDATE skin_wd SET status='failed', note=?, done_at=? WHERE id=?").run(String(note).slice(0, 200), Date.now(), id);
      if (q.credit.run(w.user_id, w.cost_c / 100, 'skin withdrawal refunded', 'wdrf:' + id, Date.now()).changes) db.prepare('UPDATE users SET bal_c = bal_c + ? WHERE id=?').run(w.cost_c, w.user_id);
      db.prepare("UPDATE bot_jobs SET status='failed', done_at=? WHERE type='give' AND status='queued' AND payload LIKE ?").run(Date.now(), '%"wd":"' + id + '"%');
      done = true; }
    db.exec('COMMIT'); if (done) log(null, 'skin withdrawal ' + id + ' refunded: ' + note); return done; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
const wdMarketJob = w => { const names = [...new Set(jsonOr(w.items, []).filter(i => !i.assetid).map(i => i.name))].slice(0, 8);
  db.prepare("INSERT INTO bot_jobs (id,type,user_id,payload,status,created_at) VALUES (?,?,?,?,'queued',?)").run('mkt_' + crypto.randomBytes(6).toString('hex'), 'market', w.user_id, JSON.stringify({ wd: w.id, game: w.game, appid: APPS[w.game], names }), Date.now()); };
function wdAdvance(w, from) {                                                                      // next step for a withdrawal: send it if every skin is in stock, otherwise check the Steam Market first
  const need = jsonOr(w.items, []).some(i => !i.assetid), to = need ? 'checking' : 'queued';
  const r = db.prepare('UPDATE skin_wd SET status=? WHERE id=? AND status=?').run(to, w.id, from); if (!r.changes) return;
  if (need) wdMarketJob(w); else wdQueueJob({ ...w, status: 'queued' });
}
function wdFulfil() { try {                                                                         // the bot inventory changed: give waiting withdrawals the skins that have arrived
  for (const w of db.prepare("SELECT * FROM skin_wd WHERE status='buying' ORDER BY created_at").all()) {
    const S = STOCK[w.game]; if (!S || Date.now() - S.at > 10 * 60e3) continue;
    const held = wdReserved(w.game), items = jsonOr(w.items, []); let ch = false;
    for (const it of items) { if (it.assetid) continue; const hit = S.items.find(x => x.name === it.name && !held.has(x.assetid)); if (hit) { it.assetid = hit.assetid; held.add(hit.assetid); ch = true; } }
    if (ch) db.prepare("UPDATE skin_wd SET items=? WHERE id=? AND status='buying'").run(JSON.stringify(items), w.id);
    if (items.every(i => i.assetid) && db.prepare("UPDATE skin_wd SET status='queued' WHERE id=? AND status='buying'").run(w.id).changes) { wdQueueJob({ ...w, items: JSON.stringify(items), status: 'queued' }); log(null, 'withdrawal ' + w.code + ': all skins are in stock now, offer queued'); }
  } } catch (e) { console.error('wdFulfil', e.message); } }
const WD = {
  approve(id) { const w = db.prepare('SELECT * FROM skin_wd WHERE id=?').get(id); if (!w) throw Object.assign(new Error('no such withdrawal'), { code: 404 }); if (w.status !== 'review') throw new Error('not waiting for approval (it is ' + w.status + ')');
    wdAdvance(w, 'review'); return w; },
  reject(id, why) { const w = db.prepare('SELECT * FROM skin_wd WHERE id=?').get(id); if (!w) throw Object.assign(new Error('no such withdrawal'), { code: 404 }); if (!['review', 'checking', 'buying', 'stuck'].includes(w.status)) throw new Error('only withdrawals that have not been sent yet can be refunded (this one is ' + w.status + ')'); wdRefund(id, 'refused: ' + why); return w; },
  complete(id) { const w = db.prepare('SELECT * FROM skin_wd WHERE id=?').get(id); if (!w) throw Object.assign(new Error('no such withdrawal'), { code: 404 }); if (w.status !== 'stuck') throw new Error('only stuck withdrawals can be marked sent (this one is ' + w.status + ')'); db.prepare("UPDATE skin_wd SET status='completed', done_at=?, note='marked sent by admin' WHERE id=?").run(Date.now(), id); return w; },
};
function wdSweep() { try {
  for (const w of db.prepare("SELECT w.id FROM skin_wd w WHERE w.status='queued' AND w.created_at < ? AND NOT EXISTS (SELECT 1 FROM bot_jobs j WHERE j.type='give' AND j.payload LIKE '%\"wd\":\"' || w.id || '\"%' AND j.status != 'queued')").all(Date.now() - 15 * 60e3)) wdRefund(w.id, 'the trade service was offline');   // never picked up: safe to refund
  db.prepare("UPDATE bot_jobs SET status='failed', done_at=? WHERE type='market' AND status IN ('queued','taken') AND created_at < ?").run(Date.now(), Date.now() - 15 * 60e3);
  for (const w of db.prepare("SELECT * FROM skin_wd WHERE status='checking'").all()) {                // the Steam Market check is retried until the bot answers
    const js = db.prepare("SELECT COUNT(*) n, MAX(created_at) last, SUM(status IN ('queued','taken')) act FROM bot_jobs WHERE type='market' AND payload LIKE ?").get('%"wd":"' + w.id + '"%');
    if (js.act) continue; if (js.n >= 6) wdRefund(w.id, 'could not check the Steam Market'); else if (!js.last || js.last < Date.now() - 60e3) wdMarketJob(w); }
  for (const w of db.prepare("SELECT id FROM skin_wd WHERE status='buying' AND created_at < ?").all(Date.now() - cfg.skinWdBuyDays * 864e5)) wdRefund(w.id, 'we could not get that skin in stock in time');
  for (const g of db.prepare("SELECT DISTINCT game FROM skin_wd WHERE status='buying'").all()) wdEnsureStock(g.game);
  wdFulfil();
  db.prepare("UPDATE skin_wd SET status='stuck', note='no answer from Steam, check the trade by hand' WHERE status IN ('queued','sent') AND created_at < ?").run(Date.now() - 3 * 3600e3);
} catch (e) { console.error('wdSweep', e.message); } }
setInterval(wdSweep, 60e3).unref();
function wdEvent(code, st, oid) {                                                                  // the bot reports what happened to a withdrawal offer
  const w = db.prepare('SELECT * FROM skin_wd WHERE code=?').get(code); if (!w) return null;
  if (st === 'accepted') { const r = db.prepare("UPDATE skin_wd SET status='completed', offer_id=COALESCE(?,offer_id), done_at=? WHERE id=? AND status IN ('queued','sent','stuck')").run(oid || null, Date.now(), w.id);
    if (!r.changes && w.status === 'failed') log(null, 'WITHDRAWAL ' + w.id + ' WAS ACCEPTED AFTER IT WAS REFUNDED — needs manual review'); return 'completed'; }
  if (['declined', 'canceled', 'expired', 'invalid'].includes(st)) { wdRefund(w.id, 'offer ' + st); return 'failed'; }
  return w.status;
}
const wdPub = w => { const it = jsonOr(w.items, []); return { id: w.id, code: w.code, game: w.game, cost: w.cost_c / 100, count: it.length, items: it.map(i => i.name), waiting: it.filter(i => !i.assetid).length, status: w.status, note: w.note || '', createdAt: w.created_at }; };

// ---- accounts: email + password (scrypt), Steam OpenID, bearer sessions ----
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const U = {
  byEmail: db.prepare('SELECT * FROM users WHERE email=?'), bySteam: db.prepare('SELECT * FROM users WHERE steam_id=?'), byId: db.prepare('SELECT * FROM users WHERE id=?'),
  ins: db.prepare('INSERT INTO users (id,email,pass_salt,pass_hash,steam_id,name,created_at) VALUES (?,?,?,?,?,?,?)'),
  sess: db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)'), getSess: db.prepare('SELECT * FROM sessions WHERE token_hash=?'), delSess: db.prepare('DELETE FROM sessions WHERE token_hash=?'),
  code: db.prepare('INSERT INTO login_codes (code_hash,user_id,expires_at) VALUES (?,?,?)'), getCode: db.prepare('SELECT * FROM login_codes WHERE code_hash=?'), delCode: db.prepare('DELETE FROM login_codes WHERE code_hash=?'),
  clean: db.prepare('DELETE FROM sessions WHERE expires_at<?'),
};
const newUserId = () => 'CR-' + crypto.randomBytes(5).toString('hex').toUpperCase();
const pubUser = u => ({ id: u.id, name: u.name, email: u.email || null, steam: !!u.steam_id, verified: !!(u.email_verified || u.steam_id), needsName: u.name_set === 0 || !NAME_RE.test(u.name || '') || nameBad(u.name || '') });
// ---- email (verification + password reset) ----
const outbox = [];                                                                 // 'console' provider keeps the last messages here (used by tests / local dev)
async function sendMail(to, subject, text) {
  if (cfg.email.provider === 'resend') {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.email.resendKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: cfg.email.from, to: [to], subject, text }) });
    if (!r.ok) throw new Error('email provider ' + r.status); return;
  }
  outbox.push({ to, subject, text, at: Date.now() }); if (outbox.length > 50) outbox.shift(); console.log('[email:console] to=' + to + ' subject=' + subject + '\n' + text);
}
const ET = { ins: db.prepare('INSERT INTO email_tokens (token_hash,user_id,kind,expires_at) VALUES (?,?,?,?)'), get: db.prepare('SELECT * FROM email_tokens WHERE token_hash=?'), del: db.prepare('DELETE FROM email_tokens WHERE token_hash=?'), delKind: db.prepare('DELETE FROM email_tokens WHERE user_id=? AND kind=?'),
  verify: db.prepare('UPDATE users SET email_verified=1 WHERE id=?'), setPw: db.prepare('UPDATE users SET pass_salt=?, pass_hash=? WHERE id=?'), killSess: db.prepare('DELETE FROM sessions WHERE user_id=?') };
const issueToken = (uid, kind, ttlMs) => { ET.delKind.run(uid, kind); const t = crypto.randomBytes(32).toString('hex'); ET.ins.run(sha(t), uid, kind, Date.now() + ttlMs); return t; };
const sendVerify = async u => { const t = issueToken(u.id, 'verify', 48 * 36e5); await sendMail(u.email, 'Confirm your email for CrystalDrop', `Hi ${u.name},\n\nConfirm your email address to unlock deposits:\n${cfg.siteUrl}/#verify=${t}\n\nThe link works once and expires in 48 hours. If you didn't create an account, ignore this email.`); };
const mailGap = new Map();                                                         // at most one email per address per minute
const mailOk = key => { const now = Date.now(); if (now - (mailGap.get(key) || 0) < 60000) return false; mailGap.set(key, now); return true; };
const startSession = uid => { const t = crypto.randomBytes(32).toString('hex'); U.sess.run(sha(t), uid, Date.now() + cfg.sessionDays * 864e5); return t; };
const authUser = req => { const m = /^Bearer (\w{64})$/.exec(req.headers.authorization || ''); if (!m) return null; const s = U.getSess.get(sha(m[1])); if (!s || s.expires_at < Date.now()) return null; const u = U.byId.get(s.user_id) || null; return u && u.banned ? null : u; };
const tries = new Map();                                                         // login/signup attempts per IP: 12 per 15 min
const tooMany = ip => { const now = Date.now(), a = (tries.get(ip) || []).filter(t => now - t < 9e5); a.push(now); tries.set(ip, a); return a.length > (+E.AUTH_RATE || 12); };
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
async function steamVerify(params) {                                              // ask Steam to confirm the signed OpenID response
  const p = new URLSearchParams(params); p.set('openid.mode', 'check_authentication');
  const r = await fetch('https://steamcommunity.com/openid/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() });
  return /is_valid\s*:\s*true/.test(await r.text());
}

// ---- providers ----
const MINC = {};
async function minCR(coin) {   // provider minimum in CR (1 CR = $1), exactly as NOWPayments reports it, cached 10 min
  if (cfg.provider === 'paygate') {                                          // PayGate: anything below the coin's forwarding fee is stuck, so ask for their minimum (USD)
    const c = MINC[coin.code]; if (c && Date.now() - c.at < 600000) return c.v; let v = cfg.min;
    try { const r = await fetch('https://api.paygate.to/crypto/' + coin.pg + '/info.php', { signal: AbortSignal.timeout(10000) }); const j = await r.json().catch(() => ({})); const m = +j.minimum; if (r.ok && m > 0) v = Math.max(cfg.min, Math.ceil(m * 1.15 * 100) / 100); } catch (e) { if (c) return c.v; }
    MINC[coin.code] = { v, at: Date.now() }; return v;
  }
  if (cfg.provider !== 'nowpayments') return cfg.min;
  const c = MINC[coin.code]; if (c && Date.now() - c.at < 600000) return c.v;
  let v = cfg.min;
  try {
    const r = await fetch((cfg.sandbox ? 'https://api-sandbox.nowpayments.io' : 'https://api.nowpayments.io') + '/v1/min-amount?currency_from=' + coin.code + '&currency_to=' + coin.code + '&fiat_equivalent=usd&is_fixed_rate=True', { headers: { 'x-api-key': cfg.apiKey }, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({})); const m = +j.fiat_equivalent; if (r.ok && m > 0) v = Math.max(cfg.min, Math.ceil(m * 100) / 100);
  } catch (e) { if (c) return c.v; }
  MINC[coin.code] = { v, at: Date.now() }; return v;
}
const PRICES = {};
async function usdPrice(coin) {                                                // USD price of one coin: CoinGecko, then Binance; cached 60 s, stale prices are used for up to 30 min if both are down
  if (coin.stable) return 1;
  const c = PRICES[coin.cg]; if (c && Date.now() - c.at < 60000) return c.v;
  let v = 0; const H = { 'User-Agent': 'CrystalDrop/1.0', Accept: 'application/json' }, tryGet = async (url, pick) => { if (v > 0) return; try { const r = await fetch(url, { headers: H, signal: AbortSignal.timeout(8000) }); const j = await r.json().catch(() => ({})); v = +pick(j) || 0; if (!(v > 0)) console.error('price source', url.split('/')[2], 'gave nothing, HTTP', r.status); } catch (e) { console.error('price source', url.split('/')[2], 'failed:', e.message); } };
  await tryGet('https://api.coinbase.com/v2/prices/' + coin.sym + '-USD/spot', j => j.data && j.data.amount);                                   // works from US data centres (Binance does not)
  await tryGet('https://api.kraken.com/0/public/Ticker?pair=' + coin.kr, j => { const k = j.result && Object.keys(j.result)[0]; return k && j.result[k].c[0]; });
  await tryGet('https://api.coingecko.com/api/v3/simple/price?ids=' + coin.cg + '&vs_currencies=usd', j => j[coin.cg] && j[coin.cg].usd);
  await tryGet('https://api.binance.com/api/v3/ticker/price?symbol=' + coin.bn, j => j.price);
  if (v > 0) { PRICES[coin.cg] = { v, at: Date.now() }; return v; }
  if (c && Date.now() - c.at < 1800e3) return c.v;
  throw new Error('price unavailable, try again in a minute');
}
// PayGate names the paid coin like erc20_usdt; for other chains the exact spelling isn't documented, so also accept the same token ticker (usdt0 counts as usdt)
const pgCoinOk = (cn, pg) => { const w = pg.replace('/', '_'); if (cn === w) return true; const t = s => String(s).split(/[_\/.\-]/).filter(Boolean).pop().replace(/0$/, ''); return t(cn) === t(pg) && /^(usdt|usdc)$/.test(t(pg)); };
const pgKey = id => crypto.createHmac('sha256', cfg.pgSecret).update('paygate:' + id).digest('hex').slice(0, 32);
const providers = {
  async paygate(d, coin) {
    const addr = cfg.pgAddr[coin.a]; if (!addr) throw new Error('this coin is not enabled yet');
    const price = await usdPrice(coin), f = Math.pow(10, coin.dec), cryptoAmount = Math.ceil(d.amount_cr / price * f) / f;
    const cb = cfg.publicUrl + '/webhook/paygate?d=' + d.id + '&k=' + pgKey(d.id);
    const r = await fetch('https://api.paygate.to/crypto/' + coin.pg + '/wallet.php?' + new URLSearchParams({ address: addr, callback: cb, pending: '0', confirmations: String(coin.pc) }), { signal: AbortSignal.timeout(20000) });
    const raw = await r.text(); let j = {}; try { j = JSON.parse(raw); } catch (e) {} if (!r.ok || !j.address_in) { console.error('paygate wallet.php', coin.pg, 'HTTP', r.status, raw.slice(0, 300)); throw new Error('provider: ' + (j.error || j.message || r.status)); }
    return { providerId: 'pg_' + d.id, address: j.address_in, memo: '', cryptoAmount, rate: price };
  },
  async nowpayments(d, coin) {
    const r = await fetch((cfg.sandbox ? 'https://api-sandbox.nowpayments.io' : 'https://api.nowpayments.io') + '/v1/payment', { method: 'POST', signal: AbortSignal.timeout(35000), headers: { 'x-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ price_amount: d.amount_cr, price_currency: 'usd', pay_currency: coin.code, order_id: d.id, order_description: 'CrystalDrop deposit', ipn_callback_url: cfg.publicUrl + '/webhook/nowpayments', is_fixed_rate: true }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('provider: ' + (j.message || r.status));
    return { providerId: String(j.payment_id), address: j.pay_address, memo: j.payin_extra_id || '', cryptoAmount: +j.pay_amount, rate: d.amount_cr / +j.pay_amount };
  },
  async mock(d, coin) { return { providerId: 'mock_' + crypto.randomBytes(6).toString('hex'), address: 'MOCK-' + coin.code.toUpperCase() + '-' + crypto.randomBytes(8).toString('hex'), memo: '', cryptoAmount: +(d.amount_cr / 100).toFixed(6), rate: 100 }; },
};

// ---- http ----
const hits = new Map();                                                         // tiny per-IP rate limit for payment creation
const limited = ip => { const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 3600e3); a.push(now); hits.set(ip, a); return a.length > (+E.PAY_RATE || 20); };
// Anti-bot: after a Turnstile check the page gets a 24 h signed pass; sign up, log in and deposits then require it (only when TURNSTILE_SECRET is set).
const humanKey = () => 'human:' + (E.TURNSTILE_SECRET || '');
const humanPass = () => { const t = String(Date.now()); return t + '.' + crypto.createHmac('sha256', humanKey()).update(t).digest('hex'); };
const humanOk = req => { if (!E.TURNSTILE_SECRET) return true; const m = /^(\d{10,15})\.([0-9a-f]{64})$/.exec(req.headers['x-human'] || ''); if (!m || Date.now() - +m[1] > 864e5 || +m[1] > Date.now() + 6e4) return false;
  const want = crypto.createHmac('sha256', humanKey()).update(m[1]).digest(); return crypto.timingSafeEqual(want, Buffer.from(m[2], 'hex')); };
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': cfg.allowOrigin, 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Human, X-Demo-Id', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(b); };
const readBody = (req, max = 1e5) => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', no); });
const sortKeys = o => Array.isArray(o) ? o.map(sortKeys) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map(k => [k, sortKeys(o[k])])) : o;
const pub = d => ({ open: !!d.open, id: d.id, status: d.status, confirmations: d.confirmations, required: d.required, txid: d.txid || undefined, address: d.address, amountCR: d.amount_cr, holdUntil: d.hold_until ? new Date(d.hold_until).toISOString() : undefined, game: d.provider === 'skins' ? gameOf(d) : undefined, trade: d.provider === 'skins' ? (String(d.raw_status || '').startsWith('sent') ? 'sent' : (d.raw_status || '')) : undefined });

const PLAY = require('./play.js')({ db, send, readBody, authUser, cfg });
const SPORTS = require('./sports.js')({ db, send, readBody, authUser, cfg, PLAY });
const POKER = require('./poker.js')({ db, send, readBody, authUser, cfg, PLAY });
const optGame = (file, args) => { try { return require(file)(args); } catch (e) { console.warn('[games] ' + file + ' not loaded: ' + e.message.split('\n')[0]); return { route: async () => false }; } };   // a missing game file never stops the site
const RSHINE = optGame('./royalshine.js', { db, authUser, PLAY, cfg });
const GATES = optGame('./gates.js', { db, authUser, send, readBody, PLAY, cfg });
const ADMIN = require('./admin.js')({ db, cfg, send, readBody, PLAY, SPORTS, POKER, killSessions: uid => ET.killSess.run(uid), reverseSkin, WD, wdQueueJob, wdPub, APPS });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress;
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (await ADMIN.route(req, res, url)) return;
    if (await SPORTS.route(req, res, url)) return;
    if (await POKER.route(req, res, url)) return;
    if (await RSHINE.route(req, res, url)) return;
    if (await GATES.route(req, res, url)) return;
    if (await PLAY.route(req, res, url)) return;
    if (req.method === 'POST' && url.pathname === '/captcha/verify') {      // Cloudflare Turnstile check (set TURNSTILE_SECRET)
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      if (!E.TURNSTILE_SECRET) return send(res, 200, { ok: true, skipped: true });
      try { const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ secret: E.TURNSTILE_SECRET, response: String(b.token || '') }) });
        const okc = !!(await r.json()).success; return send(res, 200, okc ? { ok: true, pass: humanPass() } : { ok: false }); } catch (e) { return send(res, 502, { ok: false, error: 'captcha service unreachable' }); }
    }
    // ---- withdrawals: removed. Players cannot withdraw; the endpoints answer 410. (The withdrawals table stays so old records are not lost.) ----
    if (url.pathname === '/withdrawals' || url.pathname.startsWith('/withdrawals/')) return send(res, 410, { error: 'withdrawals are not available' });
    // ---- live chat and tips ----  Chat: 5 second gap per user, 200 characters, no links, muted users blocked. Tips: whole accounts by display name, claimed by the receiver's page.
    const lastMsg = (globalThis.__lastMsg = globalThis.__lastMsg || new Map()), lastTip = (globalThis.__lastTip = globalThis.__lastTip || new Map());
    const CHAT_GAP = +E.CHAT_GAP_MS || 5000, TIP_MIN = 1, TIP_MAX = +E.TIP_MAX || 1000, TIP_DAY = +E.TIP_DAY || 5000;
    const needVerified = (u, res) => { if (!pubUser(u).verified) { send(res, 403, { error: 'confirm your email address first' }); return false; } return true; };
    if (req.method === 'GET' && url.pathname === '/chat') {
      const after = Math.max(0, +url.searchParams.get('after') || 0);
      const rows = after ? db.prepare('SELECT id, name, text, ts FROM chat WHERE id > ? ORDER BY id LIMIT 100').all(after) : db.prepare('SELECT id, name, text, ts FROM (SELECT * FROM chat ORDER BY id DESC LIMIT 60) ORDER BY id').all();
      return send(res, 200, { messages: rows, gapMs: CHAT_GAP });
    }
    if (req.method === 'POST' && url.pathname === '/chat') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'sign in to chat' }); if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' }); if (!needVerified(u, res)) return;
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const mu = db.prepare('SELECT until FROM mutes WHERE user_id=?').get(u.id); if (mu && mu.until > Date.now()) return send(res, 403, { error: 'you are muted for ' + Math.ceil((mu.until - Date.now()) / 60000) + ' more minute(s)' });
      const now = Date.now(), last = lastMsg.get(u.id) || { t: 0, text: '' }; if (now - last.t < CHAT_GAP) return send(res, 429, { error: 'wait ' + Math.ceil((CHAT_GAP - (now - last.t)) / 1000) + ' seconds between messages', retryMs: CHAT_GAP - (now - last.t) });
      const text = String(b.text || '').replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!text) return send(res, 400, { error: 'type a message first' }); if (text.length > 200) return send(res, 400, { error: 'messages are 200 characters at most' });
      if (/(https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|gg|me|ru|xyz|co|to|ly)\b)/i.test(text)) return send(res, 400, { error: 'links are not allowed in chat' });
      if (text.toLowerCase() === last.text && now - last.t < 60000) return send(res, 400, { error: 'do not repeat the same message' });
      lastMsg.set(u.id, { t: now, text: text.toLowerCase() }); const r = db.prepare('INSERT INTO chat (user_id, name, text, ts) VALUES (?,?,?,?)').run(u.id, u.name, text, now);
      db.prepare('DELETE FROM chat WHERE id <= ?').run(Number(r.lastInsertRowid) - 500); return send(res, 200, { ok: true, id: Number(r.lastInsertRowid), gapMs: CHAT_GAP });
    }
    if (req.method === 'POST' && url.pathname === '/tips') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'sign in to tip' }); if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' }); if (!needVerified(u, res)) return;
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const amt = +(+b.amount).toFixed(2), to = db.prepare('SELECT id, name FROM users WHERE name = ? COLLATE NOCASE').get(String(b.to || '').trim());
      if (!to) return send(res, 404, { error: 'no player with that display name' }); if (to.id === u.id) return send(res, 400, { error: 'you cannot tip yourself' });
      if (!(amt >= TIP_MIN) || amt > TIP_MAX) return send(res, 400, { error: 'tips are ' + TIP_MIN + ' to ' + TIP_MAX + ' CR' });
      const now = Date.now(); if (now - (lastTip.get(u.id) || 0) < 5000) return send(res, 429, { error: 'wait a few seconds between tips' });
      const day = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM tips WHERE from_id=? AND ts > ?').get(u.id, now - 864e5).s; if (day + amt > TIP_DAY) return send(res, 400, { error: 'daily tip limit is ' + TIP_DAY + ' CR' });
      const c = Math.round(amt * 100); let fail = null; db.exec('BEGIN IMMEDIATE');
      try { const w = db.prepare('SELECT bal_c, lock_c FROM users WHERE id=?').get(u.id); if (w.lock_c > 0) fail = 'Tipping unlocks after you play ' + (w.lock_c / 100).toFixed(2) + ' more CR.'; else if (w.bal_c < c) fail = 'Not enough CR.';
        else { db.prepare('UPDATE users SET bal_c = bal_c - ? WHERE id=?').run(c, u.id); db.prepare('UPDATE users SET bal_c = bal_c + ?, lock_c = lock_c + ? WHERE id=?').run(c, c, to.id); db.prepare('INSERT INTO tips (from_id, to_id, from_name, amount, ts, claimed) VALUES (?,?,?,?,?,1)').run(u.id, to.id, u.name, amt, now); } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (fail) return send(res, 400, { error: fail }); lastTip.set(u.id, now); return send(res, 200, { ok: true, to: to.name, amount: amt });
    }
    if (req.method === 'GET' && url.pathname === '/tips/incoming') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' });
      return send(res, 200, { tips: db.prepare('SELECT id, from_name, amount, ts FROM tips WHERE to_id=? AND claimed=0 ORDER BY id LIMIT 50').all(u.id) });
    }
    if (req.method === 'POST' && url.pathname === '/tips/claim') {                                    // each tip is claimed once, so a page cannot credit it twice
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' }); let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const got = []; for (const id of (Array.isArray(b.ids) ? b.ids : []).slice(0, 50)) { const r = db.prepare('UPDATE tips SET claimed=1 WHERE id=? AND to_id=? AND claimed=0').run(+id, u.id); if (r.changes) { const t = db.prepare('SELECT id, from_name, amount FROM tips WHERE id=?').get(+id); got.push(t); } }
      return send(res, 200, { claimed: got });
    }
    if (req.method === 'POST' && url.pathname === '/admin/chat/delete') {
      if (!cfg.adminToken || req.headers.authorization !== 'Bearer ' + cfg.adminToken) return send(res, 401, { error: 'unauthorized' }); let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      return send(res, 200, { deleted: db.prepare('DELETE FROM chat WHERE id=?').run(+b.id).changes });
    }
    if (req.method === 'POST' && url.pathname === '/admin/mute') {
      if (!cfg.adminToken || req.headers.authorization !== 'Bearer ' + cfg.adminToken) return send(res, 401, { error: 'unauthorized' }); let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const t = db.prepare('SELECT id FROM users WHERE name = ? COLLATE NOCASE').get(String(b.name || '')); if (!t) return send(res, 404, { error: 'no such player' });
      db.prepare('INSERT OR REPLACE INTO mutes (user_id, until) VALUES (?,?)').run(t.id, Date.now() + Math.max(1, +b.minutes || 60) * 60000); return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, provider: cfg.provider });
    if (req.method === 'POST' && url.pathname === '/auth/signup') {
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, try again later' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
      if (!EMAIL.test(email)) return send(res, 400, { error: 'enter a valid email address' });
      if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'password must be at least 8 characters' });
      const name = String(b.name || '').trim(); if (!NAME_RE.test(name)) return send(res, 400, { error: NAME_MSG });
      if (nameBad(name)) return send(res, 400, { error: NAME_BAD_MSG });
      if (db.prepare('SELECT 1 FROM users WHERE name = ? COLLATE NOCASE').get(name)) return send(res, 409, { error: 'that display name is taken' });
      if (b.adult !== true) return send(res, 400, { error: 'you must confirm you are 18 or older' });
      if (U.byEmail.get(email)) return send(res, 409, { error: 'that email is already registered' });
      const salt = crypto.randomBytes(16).toString('hex'), hash = await scrypt(pw, salt), id = newUserId();
      U.ins.run(id, email, salt, hash, null, name, Date.now()); U.clean.run(Date.now());
      const rc = String(b.ref || '').trim(); if (/^[A-Za-z0-9_-]{3,20}$/.test(rc)) db.prepare('UPDATE users SET referred_by=? WHERE id=?').run(rc, id);
      try { await sendVerify(U.byId.get(id)); mailGap.set('v:' + id, Date.now()); } catch (e) { log(null, 'verification email failed: ' + e.message); }
      return send(res, 200, { token: startSession(id), user: pubUser(U.byId.get(id)) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/login') {
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, try again later' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const u = U.byEmail.get(String(b.email || '').trim().toLowerCase()), salt = u ? u.pass_salt : 'x'.repeat(32), hash = await scrypt(String(b.password || ''), salt);   // always hash: same timing for unknown emails
      if (!u || !u.pass_hash || hash.length !== u.pass_hash.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(u.pass_hash))) return send(res, 401, { error: 'wrong email or password' });
      if (u.banned) return send(res, 403, { error: 'this account has been suspended' });
      return send(res, 200, { token: startSession(u.id), user: pubUser(u) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/verify') {
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const row = ET.get.get(sha(String(b.token || ''))); if (!row || row.kind !== 'verify' || row.expires_at < Date.now()) return send(res, 400, { error: 'this link is invalid or has expired' });
      ET.verify.run(row.user_id); ET.del.run(row.token_hash); return send(res, 200, { ok: true, user: pubUser(U.byId.get(row.user_id)) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/resend-verification') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' }); if (!u.email) return send(res, 400, { error: 'no email on this account' });
      if (u.email_verified) return send(res, 200, { ok: true, already: true }); if (!mailOk('v:' + u.id)) return send(res, 429, { error: 'wait a minute before asking again' });
      try { await sendVerify(u); } catch (e) { return send(res, 502, { error: 'could not send the email' }); } return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/auth/forgot') {                                    // always answers the same, so it can't be used to find out who has an account
      if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, try again later' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const email = String(b.email || '').trim().toLowerCase(), u = EMAIL.test(email) ? U.byEmail.get(email) : null;
      if (u && u.pass_hash && mailOk('r:' + u.id)) { try { const t = issueToken(u.id, 'reset', 36e5); await sendMail(u.email, 'Reset your CrystalDrop password', `Hi ${u.name},\n\nSomeone asked to reset your password. To choose a new one, open:\n${cfg.siteUrl}/#reset=${t}\n\nThe link works once and expires in 1 hour. If this wasn't you, ignore this email; your password stays the same.`); } catch (e) { log(null, 'reset email failed: ' + e.message); } }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/auth/reset') {
      if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, try again later' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const pw = String(b.password || ''); if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'password must be at least 8 characters' });
      const row = ET.get.get(sha(String(b.token || ''))); if (!row || row.kind !== 'reset' || row.expires_at < Date.now()) return send(res, 400, { error: 'this link is invalid or has expired' });
      const salt = crypto.randomBytes(16).toString('hex'); ET.setPw.run(salt, await scrypt(pw, salt), row.user_id); ET.del.run(row.token_hash); ET.verify.run(row.user_id);   // clicking the emailed link also proves the address
      ET.killSess.run(row.user_id);                                                                       // sign out everywhere
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/auth/change-password') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' }); if (!u.pass_hash) return send(res, 400, { error: 'this account has no password' });
      if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, try again later' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const nw = String(b.password || ''); if (nw.length < 8 || nw.length > 200) return send(res, 400, { error: 'password must be at least 8 characters' });
      const h = await scrypt(String(b.current || ''), u.pass_salt); if (h.length !== u.pass_hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(u.pass_hash))) return send(res, 401, { error: 'current password is wrong' });
      const salt = crypto.randomBytes(16).toString('hex'); ET.setPw.run(salt, await scrypt(nw, salt), u.id);
      const keep = /^Bearer (\w{64})$/.exec(req.headers.authorization)[1]; db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(u.id, sha(keep));      // other devices are signed out, this one stays
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/auth/logout-others') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' }); const keep = /^Bearer (\w{64})$/.exec(req.headers.authorization)[1];
      db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(u.id, sha(keep)); return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/auth/profile') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'not signed in' }); let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const name = String(b.name || '').trim(); if (!NAME_RE.test(name)) return send(res, 400, { error: NAME_MSG });
      if (nameBad(name)) return send(res, 400, { error: NAME_BAD_MSG });
      if (db.prepare('SELECT 1 FROM users WHERE name = ? COLLATE NOCASE AND id != ?').get(name, u.id)) return send(res, 409, { error: 'that display name is taken' });
      db.prepare('UPDATE users SET name=?, name_set=1 WHERE id=?').run(name, u.id); return send(res, 200, { user: pubUser(U.byId.get(u.id)) });
    }
    if (req.method === 'GET' && url.pathname === '/auth/me') { const u = authUser(req); return u ? send(res, 200, { user: pubUser(u) }) : send(res, 401, { error: 'not signed in' }); }
    if (req.method === 'POST' && url.pathname === '/auth/logout') { const m = /^Bearer (\w{64})$/.exec(req.headers.authorization || ''); if (m) U.delSess.run(sha(m[1])); return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/auth/exchange') {                                   // one-time code from the Steam redirect -> session token
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const row = U.getCode.get(sha(String(b.code || ''))); if (row) U.delCode.run(row.code_hash);
      if (!row || row.expires_at < Date.now()) return send(res, 400, { error: 'login link expired, try again' });
      return send(res, 200, { token: startSession(row.user_id), user: pubUser(U.byId.get(row.user_id)) });
    }
    if (req.method === 'GET' && url.pathname === '/auth/steam') {
      if (!cfg.publicUrl && cfg.provider !== 'mock') return send(res, 500, { error: 'PUBLIC_URL not set' });
      const base = cfg.publicUrl || ('http://' + req.headers.host), back = cfg.siteUrl || '';
      if (!back) return send(res, 500, { error: 'SITE_URL not set' });
      const q2 = new URLSearchParams({ 'openid.ns': 'http://specs.openid.net/auth/2.0', 'openid.mode': 'checkid_setup', 'openid.return_to': base + '/auth/steam/callback', 'openid.realm': base,
        'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select', 'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select' });
      res.writeHead(302, { Location: 'https://steamcommunity.com/openid/login?' + q2 }); return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/auth/steam/callback') {
      const base = cfg.publicUrl || ('http://' + req.headers.host), params = Object.fromEntries(url.searchParams), back = cfg.siteUrl;
      const fail = msg => { res.writeHead(302, { Location: back + '/#steamerror=' + encodeURIComponent(msg) }); res.end(); };
      const m2 = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(params['openid.claimed_id'] || '');
      if (!m2 || params['openid.return_to'] !== base + '/auth/steam/callback' || params['openid.mode'] !== 'id_res') return fail('invalid Steam response');
      let valid = false; try { valid = await steamVerify(params); } catch (e) {}
      if (!valid) return fail('Steam could not verify the login');
      let u = U.bySteam.get(m2[1]);
      if (!u) { let name = 'Player' + m2[1].slice(-4);
        if (cfg.steamKey) { try { const j = await (await fetch('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=' + cfg.steamKey + '&steamids=' + m2[1])).json(); const pn = String(j.response.players[0].personaname || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 15); if (pn.length >= 3 && !nameBad(pn) && !db.prepare('SELECT 1 FROM users WHERE name = ? COLLATE NOCASE').get(pn)) name = pn; } catch (e) {} }
        if (db.prepare('SELECT 1 FROM users WHERE name = ? COLLATE NOCASE').get(name)) name = 'Player' + crypto.randomBytes(4).toString('hex');
        const id = newUserId(); U.ins.run(id, null, null, null, m2[1], name, Date.now()); db.prepare('UPDATE users SET name_set=0 WHERE id=?').run(id); u = U.byId.get(id); }
      const code = crypto.randomBytes(24).toString('hex'); U.code.run(sha(code), u.id, Date.now() + 60000);
      res.writeHead(302, { Location: back + '/#steam=' + code }); return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/deposits/min') {       // smallest deposit the payment provider accepts for a coin
      const coin = COINS[(url.searchParams.get('coin') || '') + '|' + (url.searchParams.get('network') || '')]; if (!coin) return send(res, 400, { error: 'unsupported coin/network' });
      return send(res, 200, { minCR: await minCR(coin) });
    }
    if (req.method === 'POST' && url.pathname === '/deposits') {
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to deposit' });
      if (!pubUser(au).verified) return send(res, 403, { error: 'confirm your email address first (check your inbox)' });
      if (limited(ip)) return send(res, 429, { error: 'too many requests' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const coin = COINS[b.coin + '|' + b.network], userId = au.id, open = !(+b.amountCR > 0);                                           // always the signed-in account, never what the page claims
      if (!coin) return send(res, 400, { error: 'unsupported coin/network' });
      if (open) {                                                                   // no amount asked for: hand out an address that is credited for whatever is sent (at least the minimum)
        const old = db.prepare("SELECT * FROM deposits WHERE user_id=? AND coin=? AND network=? AND open=1 AND status IN ('pending','confirming') AND expires_at>? ORDER BY created_at DESC LIMIT 1").get(userId, b.coin, b.network, Date.now());
        if (old) return send(res, 200, { id: old.id, address: old.address, memo: old.memo, cryptoAmount: old.crypto_amount, cryptoAmt: old.crypto_amount, rate: old.rate, expiresAt: new Date(old.expires_at).toISOString(), confirmationsRequired: old.required, open: true, minCR: old.amount_cr });
      }
      const amount = open ? await minCR(coin) : +b.amountCR;
      if (!(amount >= cfg.min && amount <= cfg.max)) return send(res, 400, { error: `amount must be between ${cfg.min} and ${cfg.max} CR` });
      const d = { id: 'dep_' + crypto.randomBytes(8).toString('hex'), user_id: userId, coin: b.coin, network: b.network, amount_cr: +amount.toFixed(2), required: coin.conf, open };
      let p; try { p = await providers[cfg.provider](d, coin); } catch (e) { if (open && /too small/i.test(e.message)) { d.amount_cr = +(d.amount_cr * 1.15).toFixed(2); p = await providers[cfg.provider](d, coin); } else throw e; }   // rate moved since the minimum was read: retry just above it
      const exp = Date.now() + (open ? Math.max(cfg.ttlMin, 360) : cfg.ttlMin) * 60000;
      q.ins.run(d.id, userId, b.coin, b.network, d.amount_cr, p.cryptoAmount, p.rate, p.address, p.memo, cfg.provider, p.providerId, 'pending', coin.conf, Date.now(), exp);
      if (open) db.prepare('UPDATE deposits SET open=1 WHERE id=?').run(d.id);
      log(d.id, 'created ' + b.coin + ' ' + p.cryptoAmount);
      return send(res, 200, { id: d.id, address: p.address, memo: p.memo, cryptoAmount: p.cryptoAmount, cryptoAmt: p.cryptoAmount, rate: p.rate, expiresAt: new Date(exp).toISOString(), confirmationsRequired: coin.conf, open, minCR: open ? d.amount_cr : undefined });
    }
    let m;
    // ---- skin withdrawals (players): choose skins from our inventory, pay for them in CR ----
    if (url.pathname === '/skin-withdraw/config' && req.method === 'GET') { const au = authUser(req); return send(res, 200, { enabled: wdOn(), online: botOnline(), games: cfg.rust ? ['cs2', 'rust'] : ['cs2'], maxItems: cfg.skinWdMaxItems, autoMax: cfg.skinWdAuto, dayMax: cfg.skinWdDay, withdrawable: au ? wdWithdrawable(au.id) / 100 : 0 }); }
    if (url.pathname === '/skin-withdraw/stock' && req.method === 'GET') {
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to withdraw' }); if (!wdOn()) return send(res, 503, { error: 'skin withdrawals are not available' });
      const game = url.searchParams.get('game') === 'rust' && cfg.rust ? 'rust' : 'cs2'; if (!botOnline()) return send(res, 503, { error: 'withdrawals are unavailable right now, try again in a few minutes' });
      wdEnsureStock(game); const S = STOCK[game]; if (!S || Date.now() - S.at > 10 * 60e3) return send(res, 200, { status: 'loading' });
      const P = await skinPrices(game); if (!P) return send(res, 503, { error: 'skin prices are unavailable right now, try again shortly' });
      const held = wdReserved(game), items = [];
      for (const i of S.items) { const pr = P.get(i.name); if (!(pr >= 0.03) || pr > cfg.skinWdMaxPrice || held.has(i.assetid)) continue; items.push({ assetid: i.assetid, name: i.name, wear: i.wear, icon: i.icon, cost: wdCostC(pr) / 100 }); }
      items.sort((a, b) => b.cost - a.cost); return send(res, 200, { status: 'ready', items, withdrawable: wdWithdrawable(au.id) / 100 });
    }
    if (url.pathname === '/skin-withdraw/catalog' && req.method === 'GET') {                         // every skin sold on the Steam Market that we can order, found by name
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to withdraw' }); if (!wdOn()) return send(res, 503, { error: 'skin withdrawals are not available' });
      const game = url.searchParams.get('game') === 'rust' && cfg.rust ? 'rust' : 'cs2', words = String(url.searchParams.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
      if (words.join('').length < 3) return send(res, 200, { items: [], hint: 'type at least 3 letters' });
      const P = await skinPrices(game); if (!P) return send(res, 503, { error: 'skin prices are unavailable right now, try again shortly' });
      const held = wdReserved(game), S = STOCK[game], inStock = new Map(); if (S && Date.now() - S.at < 10 * 60e3) for (const i of S.items) if (!held.has(i.assetid)) inStock.set(i.name, (inStock.get(i.name) || 0) + 1);
      const out = []; for (const [name, pr] of P) { if (!(pr >= 0.03) || pr > cfg.skinWdMaxPrice) continue; const l = name.toLowerCase(); if (words.every(w => l.includes(w))) out.push({ name, cost: wdCostC(pr) / 100, stock: inStock.get(name) || 0 }); }
      out.sort((a, b) => (b.stock > 0) - (a.stock > 0) || a.name.length - b.name.length || a.name.localeCompare(b.name)); return send(res, 200, { items: out.slice(0, 40), more: out.length > 40 });
    }
    if (url.pathname === '/skin-withdraw/mine' && req.method === 'GET') { const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in' }); return send(res, 200, { items: db.prepare('SELECT * FROM skin_wd WHERE user_id=? ORDER BY created_at DESC LIMIT 10').all(au.id).map(wdPub) }); }
    if (url.pathname === '/skin-withdraw' && req.method === 'POST') {
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to withdraw' }); if (!pubUser(au).verified) return send(res, 403, { error: 'confirm your email address first (check your inbox)' });
      if (!wdOn()) return send(res, 503, { error: 'skin withdrawals are not available' }); if (limited(ip)) return send(res, 429, { error: 'too many requests' });
      if (!botOnline()) return send(res, 503, { error: 'withdrawals are unavailable right now, try again in a few minutes' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const tu = String(b.tradeUrl || '').trim(); if (!TRADE_URL.test(tu)) return send(res, 400, { error: 'enter your Steam trade URL (https://steamcommunity.com/tradeoffer/new/?partner=...&token=...)' });
      if (au.steam_id && steamId64(tu) !== String(au.steam_id)) return send(res, 400, { error: 'that trade URL belongs to a different Steam account than the one linked to your account' });
      const game = b.game === 'rust' && cfg.rust ? 'rust' : 'cs2', ids = [...new Set((Array.isArray(b.assetids) ? b.assetids : []).map(x => String(x)))];
      const names = [...new Set((Array.isArray(b.names) ? b.names : []).map(x => String(x).slice(0, 120)))];
      if (!ids.length && !names.length) return send(res, 400, { error: 'choose at least one skin' }); if (ids.length + names.length > cfg.skinWdMaxItems) return send(res, 400, { error: 'at most ' + cfg.skinWdMaxItems + ' skins per withdrawal' }); if (names.length > 5) return send(res, 400, { error: 'you can order at most 5 skins that are not in stock at once' });
      const S = STOCK[game] || { at: 0, items: [] }; if (ids.length && Date.now() - S.at > 10 * 60e3) return send(res, 409, { error: 'the skin list is out of date, reload it' });
      const P = await skinPrices(game); if (!P) return send(res, 503, { error: 'skin prices are unavailable right now, try again shortly' });
      const have = new Map(S.items.map(i => [i.assetid, i])), items = []; let cost = 0;
      for (const a of ids) { const it = have.get(a), pr = it && P.get(it.name); if (!it || !(pr >= 0.03) || pr > cfg.skinWdMaxPrice) return send(res, 409, { error: 'one of those skins is no longer available, reload the list' }); const c = wdCostC(pr); cost += c; items.push({ assetid: a, name: it.name, price: pr, cost: c / 100 }); }
      const taken = new Set([...wdReserved(game), ...ids]);
      for (const n of names) { const pr = P.get(n); if (!(pr >= 0.03) || pr > cfg.skinWdMaxPrice) return send(res, 409, { error: 'that skin is not available for withdrawal: ' + n.slice(0, 60) }); const c = wdCostC(pr), hit = Date.now() - S.at < 10 * 60e3 ? S.items.find(x => x.name === n && !taken.has(x.assetid)) : null; if (hit) taken.add(hit.assetid); cost += c; items.push({ assetid: hit ? hit.assetid : null, name: n, price: pr, cost: c / 100 }); }
      if (cost > cfg.skinWdDay * 100) return send(res, 400, { error: 'the daily withdrawal limit is ' + cfg.skinWdDay + ' CR' });
      const id = 'swd_' + crypto.randomBytes(8).toString('hex'); let code; do { code = 'WD-' + crypto.randomBytes(3).toString('hex').slice(0, 4).toUpperCase(); } while (db.prepare('SELECT 1 FROM skin_wd WHERE code=?').get(code));
      const review = cost > cfg.skinWdAuto * 100, needs = items.some(i => !i.assetid); let fail = '';
      db.exec('BEGIN IMMEDIATE');
      try {
        const held = wdReserved(game), open = db.prepare("SELECT COUNT(*) n FROM skin_wd WHERE user_id=? AND status IN ('review','checking','buying','queued','sent','stuck')").get(au.id).n;
        const day = db.prepare("SELECT COALESCE(SUM(cost_c),0) s FROM skin_wd WHERE user_id=? AND status != 'failed' AND created_at > ?").get(au.id, Date.now() - 864e5).s, u = db.prepare('SELECT bal_c, lock_c FROM users WHERE id=?').get(au.id);
        if (items.some(i => i.assetid && held.has(i.assetid))) fail = 'one of those skins was just taken, reload the list';
        else if (open >= 3) fail = 'you already have 3 withdrawals in progress, wait for them to finish';
        else if (day + cost > cfg.skinWdDay * 100) fail = 'the daily withdrawal limit is ' + cfg.skinWdDay + ' CR';
        else if (u.lock_c > 0) fail = 'play through the CR you bought once to unlock withdrawals (' + (u.lock_c / 100).toFixed(2) + ' CR left to play)';
        else if (cost > u.bal_c) fail = 'not enough CR: these skins cost ' + (cost / 100).toFixed(2) + ' CR and you have ' + (u.bal_c / 100).toFixed(2);
        if (fail) db.exec('ROLLBACK');
        else {
          q.credit.run(au.id, -cost / 100, 'skin withdrawal', 'wd:' + id, Date.now()); db.prepare('UPDATE users SET bal_c = bal_c - ? WHERE id=?').run(cost, au.id);
          const w = { id, user_id: au.id, game, trade_url: tu, items: JSON.stringify(items), cost_c: cost, status: review ? 'review' : needs ? 'checking' : 'queued', code, created_at: Date.now() };
          db.prepare('INSERT INTO skin_wd (id,user_id,game,trade_url,items,cost_c,status,code,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(w.id, w.user_id, w.game, w.trade_url, w.items, w.cost_c, w.status, w.code, w.created_at);
          if (!review) { if (needs) wdMarketJob(w); else wdQueueJob(w); } db.exec('COMMIT');
        }
      } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
      if (fail) return send(res, 400, { error: fail });
      log(null, 'skin withdrawal ' + id + ' ' + code + ' ' + (cost / 100) + ' CR ' + items.length + ' skin(s) ' + (review ? 'WAITING FOR APPROVAL' : needs ? 'checking the Steam Market' : 'queued')); return send(res, 200, { id, code, cost: cost / 100, count: items.length, status: review ? 'review' : needs ? 'checking' : 'queued', waiting: items.filter(i => !i.assetid).length });
    }
    if (req.method === 'GET' && url.pathname === '/skin-deposits/config') return send(res, 200, { enabled: cfg.skins !== 'off', demo: cfg.skins === 'mock', real: cfg.skins === 'bot', online: cfg.skins === 'mock' || (cfg.skins === 'bot' && botOnline()), rate: cfg.skinRate, rates: { cs2: cfg.skinRate, rust: cfg.skinRateRust }, games: cfg.rust ? ['cs2', 'rust'] : ['cs2'], maxItems: cfg.skinMaxItems, min: cfg.min, max: cfg.max, ttlMin: cfg.skinTtlMin, bot: cfg.skinBot, instantMax: cfg.skinInstantMax, holdDays: cfg.skinHoldDays });
    if (cfg.skins === 'bot' && req.method === 'POST' && url.pathname === '/skin-deposits/inventory') {      // step 1: ask our bot to read the player's (public) CS2 inventory
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to deposit' });
      if (!pubUser(au).verified) return send(res, 403, { error: 'confirm your email address first (check your inbox)' });
      if (limited(ip)) return send(res, 429, { error: 'too many requests' });
      if (!botOnline()) return send(res, 503, { error: 'skin deposits are unavailable right now, try again in a few minutes' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const tu = String(b.tradeUrl || '').trim(); if (!TRADE_URL.test(tu)) return send(res, 400, { error: 'enter your Steam trade URL (https://steamcommunity.com/tradeoffer/new/?partner=...&token=...)' });
      const game = b.game === 'rust' && cfg.rust ? 'rust' : 'cs2', sid = steamId64(tu), recent = db.prepare("SELECT id FROM bot_jobs WHERE type='inventory' AND user_id=? AND created_at > ? AND status != 'failed' AND payload LIKE ? ORDER BY created_at DESC LIMIT 1").get(au.id, Date.now() - 60000, '%"steamid":"' + sid + '","game":"' + game + '"%');
      if (recent) return send(res, 200, { invId: recent.id });
      const id = 'inv_' + crypto.randomBytes(8).toString('hex'); db.prepare("INSERT INTO bot_jobs (id,type,user_id,payload,status,created_at) VALUES (?,?,?,?,'queued',?)").run(id, 'inventory', au.id, JSON.stringify({ steamid: sid, game, appid: APPS[game] }), Date.now());
      return send(res, 200, { invId: id });
    }
    if (cfg.skins === 'bot' && req.method === 'GET' && (m = url.pathname.match(/^\/skin-deposits\/inventory\/([\w-]+)$/))) {   // step 2: poll until the bot has the list, then price it here
      const au = authUser(req), j = db.prepare("SELECT * FROM bot_jobs WHERE id=? AND type='inventory'").get(m[1]); if (!au || !j || j.user_id !== au.id) return send(res, 404, { error: 'not found' });
      if (j.status === 'queued' || j.status === 'taken') return send(res, 200, { status: 'pending' });
      const r = jsonOr(j.result, {}); if (j.status !== 'done') return send(res, 200, { status: 'failed', error: String(r.error || 'could not read the inventory').slice(0, 200) });
      const game = jsonOr(j.payload, {}).game === 'rust' ? 'rust' : 'cs2', rate = rateOf(game), P = await skinPrices(game); if (!P) return send(res, 200, { status: 'failed', error: 'skin prices are unavailable right now, try again shortly' });
      let hidden = 0; const items = [];
      for (const it of Array.isArray(r.items) ? r.items : []) { const pr = P.get(it.name); if (!(pr >= 0.03) || !it.assetid) { hidden++; continue; } items.push({ assetid: String(it.assetid), name: String(it.name).slice(0, 120), wear: String(it.wear || '').slice(0, 24), icon: /^[\w-]{20,400}$/.test(String(it.icon || '')) ? it.icon : '', price: pr, credit: Math.floor(+(pr * rate * 100).toFixed(6)) / 100 }); }
      items.sort((a, b2) => b2.price - a.price);
      return send(res, 200, { status: 'ready', items: items.slice(0, 400), hidden, rate, game });
    }
    if (url.pathname.startsWith('/bot/')) {                                                                 // the bot worker (bot.js): authenticated with BOT_TOKEN
      if (!botAuth(req)) return send(res, 401, { error: 'unauthorized' });
      botSeen = Date.now();
      if (req.method === 'GET' && url.pathname === '/bot/jobs') {
        const jobs = db.prepare("SELECT id, type, payload FROM bot_jobs WHERE status='queued' ORDER BY created_at LIMIT 20").all();
        for (const j of jobs) db.prepare("UPDATE bot_jobs SET status='taken' WHERE id=?").run(j.id);
        const watch = db.prepare("SELECT address AS code, raw_status, status FROM deposits WHERE provider='skins' AND (status='held' OR (status='credited' AND credited_at > ?)) LIMIT 300").all(Date.now() - cfg.skinHoldDays * 86400e3).map(w => ({ code: w.code, offerId: (String(w.raw_status || '').match(/:(\d+)$/) || [])[1] || null })).filter(w => w.offerId);
        return send(res, 200, { jobs: jobs.map(j => ({ id: j.id, type: j.type, payload: jsonOr(j.payload, {}) })), watch, now: Date.now() });
      }
      if (req.method === 'POST' && (m = url.pathname.match(/^\/bot\/jobs\/([\w-]+)$/))) {
        let b; try { b = JSON.parse(await readBody(req, 800000)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
        const j = db.prepare('SELECT * FROM bot_jobs WHERE id=?').get(m[1]); if (!j) return send(res, 404, { error: 'unknown job' });
        const ok = !!b.ok;
        if (j.type === 'stock') {                                                                     // our own inventory: keep it in memory, not in the jobs table
          const pl = jsonOr(j.payload, {}); if (ok && b.result && Array.isArray(b.result.items) && APPS[pl.game]) STOCK[pl.game] = { at: Date.now(), items: b.result.items.slice(0, 600).map(x => ({ assetid: String(x.assetid || '').slice(0, 24), name: String(x.name || '').slice(0, 120), wear: String(x.wear || '').slice(0, 30), icon: String(x.icon || '').slice(0, 300) })).filter(x => x.assetid && x.name) };
          db.prepare('UPDATE bot_jobs SET status=?, result=?, done_at=? WHERE id=?').run(ok ? 'done' : 'failed', JSON.stringify(ok ? { n: ((b.result || {}).items || []).length } : { error: String(b.error || 'failed').slice(0, 200) }), Date.now(), j.id);
          wdFulfil(); return send(res, 200, { ok: true });
        }
        db.prepare('UPDATE bot_jobs SET status=?, result=?, done_at=? WHERE id=?').run(ok ? 'done' : 'failed', JSON.stringify(ok ? (b.result || {}) : { error: String(b.error || 'failed').slice(0, 200) }), Date.now(), j.id);
        if (j.type === 'market') { const pl = jsonOr(j.payload, {}), w = db.prepare('SELECT * FROM skin_wd WHERE id=?').get(pl.wd);
          if (ok && w && w.status === 'checking') { const res = new Map(((b.result || {}).items || []).map(x => [String(x.name), !!x.ok])), bad = (pl.names || []).filter(n => res.get(n) !== true);
            if (bad.length) wdRefund(w.id, 'not sold on the Steam Market: ' + bad.join(', ').slice(0, 100)); else if (db.prepare("UPDATE skin_wd SET status='buying' WHERE id=? AND status='checking'").run(w.id).changes) { log(null, 'withdrawal ' + w.code + ' needs skins we do not have: shown in Skins to buy'); wdFulfil(); } } }
        if (j.type === 'give') { const pl = jsonOr(j.payload, {});
          if (ok && b.result && b.result.offerId) { db.prepare("UPDATE skin_wd SET status='sent', offer_id=? WHERE id=? AND status='queued'").run(String(b.result.offerId).replace(/\D/g, '').slice(0, 20), pl.wd); log(null, 'withdrawal ' + pl.code + ' offer ' + b.result.offerId + ' sent'); }
          else if (!ok) wdRefund(pl.wd, 'could not send the offer: ' + String(b.error || 'failed').slice(0, 120)); }

        if (j.type === 'trade') {
          const pl = jsonOr(j.payload, {}), d = q.get.get(pl.depositId);
          if (d) { if (ok && b.result && b.result.offerId) { if (d.status === 'pending') db.prepare("UPDATE deposits SET raw_status=? WHERE id=?").run('sent:' + String(b.result.offerId).replace(/\D/g, '').slice(0, 20), d.id); log(d.id, 'trade offer ' + b.result.offerId + ' sent'); } else if (!ok && d.status === 'pending') { q.upd.run('expired', d.confirmations, null, 'bot: ' + String(b.error || 'failed').slice(0, 80), d.id); log(d.id, 'bot could not send the offer: ' + String(b.error || '').slice(0, 150)); } }
        }
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/bot/offer-event') {
        let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
        if (/^WD-/.test(String(b.code || ''))) { const r = wdEvent(String(b.code), String(b.state || ''), String(b.offerId || '').replace(/\D/g, '').slice(0, 20)); return r ? send(res, 200, { ok: true, status: r }) : send(res, 404, { error: 'unknown withdrawal code' }); }
        const d = db.prepare("SELECT * FROM deposits WHERE address=? AND provider='skins'").get(String(b.code || '')); if (!d) return send(res, 404, { error: 'unknown trade code' });

        const st = String(b.state || ''), oid = String(b.offerId || '').replace(/\D/g, '').slice(0, 20);
        if (st === 'accepted') {
          if (d.status !== 'pending' && d.status !== 'expired') return send(res, 200, { ok: true, status: d.status });   // already handled (the bot may repeat itself)
          const P = await skinPrices(gameOf(d)); if (!P) return send(res, 503, { error: 'prices unavailable, retry' });     // bot retries later; nothing is lost
          const asked = new Map(jsonOr(d.items, []).map(i => [String(i.assetid), i])), got = [];
          for (const x of Array.isArray(b.items) ? b.items : []) { const pr = P.get(String(x.name || '')); if (pr >= 0.03) got.push({ assetid: String(x.assetid || ''), name: String(x.name), price: Math.min(pr, (asked.get(String(x.assetid)) || {}).price || pr) }); }   // never more than the price shown when the offer was made
          return send(res, 200, { ok: true, status: finishSkin(d, got, oid) });
        }
        if (st === 'reversed') return send(res, 200, { ok: true, status: reverseSkin(d, 'steam rolled the trade back') });
        if (['declined', 'canceled', 'expired', 'invalid'].includes(st)) { if (d.status === 'pending') { q.upd.run('expired', d.confirmations, null, 'offer ' + st, d.id); log(d.id, 'offer ' + st); } return send(res, 200, { ok: true, status: q.get.get(d.id).status }); }
        return send(res, 400, { error: 'unknown state' });
      }
      return send(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST' && url.pathname === '/skin-deposits') {                                       // CS2 skins -> CR. 'mock' = demo trades; real trade bots plug in behind this same route
      if (!humanOk(req)) return send(res, 403, { error: 'verification required, reload the page' });
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in to deposit' });
      if (!pubUser(au).verified) return send(res, 403, { error: 'confirm your email address first (check your inbox)' });
      if (cfg.skins === 'off') return send(res, 503, { error: 'skin deposits are not available yet' });
      if (limited(ip)) return send(res, 429, { error: 'too many requests' });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const tu = String(b.tradeUrl || '').trim(); if (!TRADE_URL.test(tu)) return send(res, 400, { error: 'enter your Steam trade URL (https://steamcommunity.com/tradeoffer/new/?partner=...&token=...)' });
      if (cfg.skins === 'bot') {                                                                      // real skins: price comes from the inventory the bot read + Skinport, never from the browser
        if (!botOnline()) return send(res, 503, { error: 'skin deposits are unavailable right now, try again in a few minutes' });
        const j = db.prepare("SELECT * FROM bot_jobs WHERE id=? AND type='inventory' AND status='done'").get(String(b.invId || '')); if (!j || j.user_id !== au.id || j.created_at < Date.now() - 20 * 60e3) return send(res, 400, { error: 'your inventory list expired, load it again' });
        const ids = [...new Set((Array.isArray(b.assetids) ? b.assetids : []).map(String))]; if (!ids.length || ids.length > cfg.skinMaxItems) return send(res, 400, { error: `choose 1 to ${cfg.skinMaxItems} skins` });
        const game = jsonOr(j.payload, {}).game === 'rust' ? 'rust' : 'cs2', rate = rateOf(game);
        const P = await skinPrices(game); if (!P) return send(res, 503, { error: 'skin prices are unavailable right now, try again shortly' });
        const inv = new Map((jsonOr(j.result, {}).items || []).map(i => [String(i.assetid), i])), items = []; let value = 0;
        for (const id of ids) { const it = inv.get(id), pr = it && P.get(it.name); if (!it || !(pr >= 0.03)) return send(res, 400, { error: 'one of those skins can no longer be deposited, reload your inventory' }); items.push({ assetid: id, name: String(it.name).slice(0, 120), wear: String(it.wear || '').slice(0, 24), price: pr }); value += pr; }
        value = +value.toFixed(2); const credit = Math.floor(+(value * rate * 100).toFixed(6)) / 100;
        if (!(credit >= cfg.min && credit <= cfg.max)) return send(res, 400, { error: `the offer must be worth between ${cfg.min} and ${cfg.max} CR after the ${Math.round(rate * 100)}% rate` });
        for (const o of db.prepare("SELECT items FROM deposits WHERE provider='skins' AND status='pending' AND expires_at > ?").all(Date.now())) if (jsonOr(o.items, []).some(i => ids.includes(String(i.assetid)))) return send(res, 400, { error: 'one of those skins is already in an open offer' });
        db.prepare("UPDATE deposits SET status='expired', raw_status='replaced' WHERE user_id=? AND provider='skins' AND status='pending'").run(au.id);   // one open offer per player
        const id = 'dep_' + crypto.randomBytes(8).toString('hex'), code = 'CD-' + Array.from(crypto.randomBytes(4), x => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[x % 31]).join(''), exp = Date.now() + Math.max(cfg.skinTtlMin, 15) * 60000;
        q.ins.run(id, au.id, 'CS2', game === 'rust' ? 'Rust' : 'Steam trade', credit, items.length, rate, code, '', 'skins', 'skin_' + crypto.randomBytes(6).toString('hex'), 'pending', 1, Date.now(), exp);
        db.prepare('UPDATE deposits SET items=?, trade_url=? WHERE id=?').run(JSON.stringify(items), tu, id);
        db.prepare("INSERT INTO bot_jobs (id,type,user_id,payload,status,created_at) VALUES (?,?,?,?,'queued',?)").run('trd_' + crypto.randomBytes(8).toString('hex'), 'trade', au.id, JSON.stringify({ depositId: id, code, tradeUrl: tu, steamid: steamId64(tu), assetids: ids, game, appid: APPS[game], message: 'CrystalDrop deposit ' + code, ttlMin: Math.max(cfg.skinTtlMin, 15) }), Date.now());
        log(id, 'skin offer queued: ' + items.length + ' items, value ' + value + ', credit ' + credit);
        const instantLeft = Math.max(0, cfg.skinInstantMax - db.prepare("SELECT COALESCE(SUM(amount_cr),0) s FROM deposits WHERE user_id=? AND provider='skins' AND status IN ('credited','held') AND (hold_until IS NULL OR status='held') AND created_at > ?").get(au.id, Date.now() - cfg.skinHoldDays * 86400e3).s);
        return send(res, 200, { id, code, bot: cfg.skinBot, game, value, credit, rate, count: items.length, expiresAt: new Date(exp).toISOString(), demo: false, held: credit > instantLeft, holdDays: cfg.skinHoldDays });
      }
      const its = Array.isArray(b.items) ? b.items : []; if (!its.length || its.length > cfg.skinMaxItems) return send(res, 400, { error: `choose 1 to ${cfg.skinMaxItems} skins` });
      const items = []; let value = 0;
      for (const it of its) { const name = String(it && it.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120), price = +(it && it.price); if (name.length < 3 || !(price >= 0.03 && price <= cfg.max)) return send(res, 400, { error: 'invalid skin in the offer' }); items.push({ name, price: +price.toFixed(2), wear: String(it.wear || '').slice(0, 20) }); value += price; }
      value = +value.toFixed(2); const credit = Math.floor(+(value * cfg.skinRate * 100).toFixed(6)) / 100;
      if (!(credit >= cfg.min && credit <= cfg.max)) return send(res, 400, { error: `the offer must be worth between ${cfg.min} and ${cfg.max} CR after the ${Math.round(cfg.skinRate * 100)}% rate` });
      const id = 'dep_' + crypto.randomBytes(8).toString('hex'), code = 'CD-' + Array.from(crypto.randomBytes(4), x => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[x % 31]).join(''), exp = Date.now() + cfg.skinTtlMin * 60000;
      q.ins.run(id, au.id, 'CS2', 'Steam trade', credit, items.length, cfg.skinRate, code, '', 'skins', 'skin_' + crypto.randomBytes(6).toString('hex'), 'pending', 1, Date.now(), exp);
      db.prepare('UPDATE deposits SET items=?, trade_url=? WHERE id=?').run(JSON.stringify(items), tu, id); log(id, 'skin offer ' + items.length + ' items, value ' + value + ', credit ' + credit);
      return send(res, 200, { id, code, bot: cfg.skinBot, value, credit, rate: cfg.skinRate, count: items.length, expiresAt: new Date(exp).toISOString(), demo: cfg.skins === 'mock' });
    }
    if (cfg.skins === 'mock' && req.method === 'POST' && (m = url.pathname.match(/^\/skin-deposits\/([\w-]+)\/simulate$/))) {   // demo only: pretend the player accepted the trade
      const au = authUser(req), d = q.get.get(m[1]); if (!au || !d || d.user_id !== au.id || d.coin !== 'CS2') return send(res, 404, { error: 'not found' });
      if (d.status === 'pending' && d.expires_at < Date.now()) return send(res, 400, { error: 'this trade offer has expired' });
      return send(res, 200, { status: applyStatus(d, 'finished', 'demotrade_' + crypto.randomBytes(4).toString('hex')) });
    }
    if (req.method === 'GET' && url.pathname === '/my/transactions') {                                 // the player's own credits/debits and paid deposits, so history survives a reload
      const au = authUser(req); if (!au) return send(res, 401, { error: 'sign in' });
      const led = db.prepare('SELECT id, amount, reason, ref, created_at FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 300').all(au.id).map(r => ({ id: r.id, amount: r.amount, reason: r.reason, ref: r.ref, t: r.created_at }));
      const dep = db.prepare("SELECT id, coin, network, amount_cr, crypto_amount, txid, created_at, credited_at FROM deposits WHERE user_id=? AND status='credited' ORDER BY COALESCE(credited_at, created_at) DESC LIMIT 100").all(au.id).map(r => ({ id: r.id, coin: r.coin, network: r.network, amount: r.amount_cr, cryptoAmount: r.crypto_amount, txid: r.txid || '', t: r.credited_at || r.created_at }));
      return send(res, 200, { ledger: led, deposits: dep }); }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/deposits\/([\w-]+)$/))) {
      let d = q.get.get(m[1]); const au = authUser(req); if (!au || !d || d.user_id !== au.id) return send(res, 404, { error: 'not found' });
      if (d.status === 'pending' && d.expires_at < Date.now() - 6 * 3600e3) { q.upd.run('expired', d.confirmations, null, d.raw_status, d.id); d.status = 'expired'; }   // keep a grace period: late payments can still arrive
      if (cfg.provider === 'nowpayments' && d.provider_id && d.status !== 'credited' && d.status !== 'expired' && Date.now() - (POLLED.get(d.id) || 0) > 8000) {   // don't rely on the webhook alone: ask NOWPayments directly
        POLLED.set(d.id, Date.now());
        try {
          const pr = await fetch((cfg.sandbox ? 'https://api-sandbox.nowpayments.io' : 'https://api.nowpayments.io') + '/v1/payment/' + encodeURIComponent(d.provider_id), { headers: { 'x-api-key': cfg.apiKey }, signal: AbortSignal.timeout(12000) });
          const pj = await pr.json().catch(() => ({}));
          if (pr.ok && pj.payment_status) {
            const paid = +pj.actually_paid_at_fiat > 0 ? +pj.actually_paid_at_fiat : (+pj.actually_paid > 0 ? +pj.actually_paid * (d.rate || 0) : 0);
            applyStatus(d, pj.payment_status, pj.payin_hash || pj.payout_hash, paid);
            d = q.get.get(d.id);
          }
        } catch (e) { /* provider unreachable: the webhook may still arrive */ }
      }
      return send(res, 200, pub(d));
    }
    if (cfg.provider === 'paygate' && req.method === 'GET' && url.pathname === '/webhook/paygate') {          // PayGate.to calls this (GET) once the payment is confirmed and forwarded to your wallet
      const id = String(url.searchParams.get('d') || ''), k = String(url.searchParams.get('k') || ''), want = pgKey(id);
      if (!(k.length === want.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want)))) { log(null, 'paygate callback with a bad key from ' + ip); res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('bad key'); }
      const d = q.get.get(id), txid = String(url.searchParams.get('txid_in') || '').slice(0, 200), got = +url.searchParams.get('value_coin'), cn = String(url.searchParams.get('coin') || '').toLowerCase();
      const okText = t => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(t || 'ok'); };
      if (!d || d.provider !== 'paygate') return okText();
      const coin = COINS[d.coin + '|' + d.network];
      if (!coin || !pgCoinOk(cn, coin.pg) || !(got > 0)) { log(d.id, 'paygate callback does not match this deposit: coin=' + cn + ' value=' + got); return okText(); }
      if (d.status === 'credited') { log(d.id, 'EXTRA PAYMENT after the deposit was credited: ' + got + ' ' + cn + ' tx ' + txid + ' — needs manual review'); return okText(); }
      let price; try { price = await usdPrice(coin); } catch (e) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('price unavailable'); }     // non-200: PayGate retries later
      const paid = got * price;
      let raw = 'finished'; if (!d.open && paid < d.amount_cr * 0.98) raw = 'partially_paid';       // fixed amount: sent noticeably less than asked -> manual review, nothing credited
      log(d.id, 'paygate callback ' + got + ' ' + cn + ' ≈ ' + paid.toFixed(2) + ' CR, tx ' + txid);
      applyStatus(d, raw, txid, paid); return okText();
    }
    if (req.method === 'POST' && url.pathname === '/webhook/nowpayments') {
      const raw = await readBody(req), sig = String(req.headers['x-nowpayments-sig'] || '');
      let body; try { body = JSON.parse(raw); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const want = crypto.createHmac('sha512', cfg.ipnSecret).update(JSON.stringify(sortKeys(body))).digest('hex');
      const ok = sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
      if (!ok) { log(null, 'webhook with bad signature from ' + ip); return send(res, 401, { error: 'bad signature' }); }
      const d = q.byProv.get(String(body.payment_id)); if (!d) return send(res, 200, { ok: true, ignored: true });
      const paid = +body.actually_paid_at_fiat > 0 ? +body.actually_paid_at_fiat : (+body.actually_paid > 0 ? +body.actually_paid * (d.rate || 0) : 0);
      const st = applyStatus(d, body.payment_status, body.payin_hash || body.payout_hash, paid);
      return send(res, 200, { ok: true, status: st });
    }
    if (cfg.provider === 'mock' && req.method === 'POST' && (m = url.pathname.match(/^\/dev\/pay\/([\w-]+)$/))) {   // test helper, mock mode only
      const d = q.get.get(m[1]); if (!d) return send(res, 404, { error: 'not found' });
      const sp = new URL(req.url, 'http://x').searchParams, st = applyStatus(d, sp.get('status') || 'finished', 'mocktx_' + crypto.randomBytes(4).toString('hex'), +sp.get('paid') || 0); return send(res, 200, { status: st });
    }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/balance\/([^/]+)$/))) {                                     // credited-by-deposit total for a user (admin only)
      if (!cfg.adminToken || req.headers.authorization !== 'Bearer ' + cfg.adminToken) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, { userId: decodeURIComponent(m[1]), deposited: q.bal.get(decodeURIComponent(m[1])).b });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); send(res, 500, { error: e.message || 'server error' }); }
});
if (require.main === module) server.listen(cfg.port, () => console.log(`deposit server on :${cfg.port} · provider=${cfg.provider} · min ${cfg.min} max ${cfg.max} CR` + (cfg.allowOrigin === '*' ? ' · WARNING: ALLOWED_ORIGIN not set' : '')));
module.exports = { server, cfg, db, outbox, releaseHolds, sweep: wdSweep, STOCK, POKER };
