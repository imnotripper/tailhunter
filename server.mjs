// TAILHUNTER — Solana long-tail trading desk (paper trading only).
// Zero-dependency Node server: static frontend + cached CoinGecko/GeckoTerminal data layer.
//
// Data sources (all keyless, no API key required):
//   - GeckoTerminal (CoinGecko onchain API): Solana new pools, pool OHLCV, token data.
//   - CoinGecko keyless public API: market context (used for the header ticker).
// If COINGECKO_API_KEY is set (e.g. the hackathon Analyst key), it is sent as
// x-cg-demo-api-key / pro header where applicable — never required, never committed.
//
// Rate-limit discipline: keyless tiers are tight (~5 calls/min on CoinGecko), so every
// upstream call goes through a serial queue with a minimum interval, responses are
// cached in memory + on disk, and stale cache is served (flagged) when upstream fails.

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8741);
const GT = 'https://api.geckoterminal.com/api/v2';
const CG = 'https://api.coingecko.com/api/v3';
const API_KEY = process.env.COINGECKO_API_KEY || '';
const CACHE_DIR = join(__dir, 'cache');
const STORE_FILE = join(CACHE_DIR, 'store.json');
const SEED_FILE = join(__dir, 'seed', 'store.json'); // real captured snapshot, cold-start fallback
const MIN_UPSTREAM_GAP_MS = 1500; // serial queue spacing for upstream calls

// ---------------------------------------------------------------- cache layer
const cache = new Map(); // key -> { at, ttl, data }
let storeLoaded = false;

async function loadStore() {
  if (storeLoaded) return;
  storeLoaded = true;
  try {
    const raw = await readFile(STORE_FILE, 'utf8');
    const obj = JSON.parse(raw);
    for (const [k, v] of Object.entries(obj)) cache.set(k, v);
  } catch { /* cold start */ }
  // Cold start on a fresh host (e.g. Render): cache/ is empty and the shared
  // egress IP can be keyless-rate-limited (429) before any live fetch lands,
  // which used to 502 the whole screener. Seed with a real captured snapshot;
  // entries keep their capture time, so the UI labels them SNAPSHOT (stale)
  // and the first successful live fetch replaces them.
  if (cache.size === 0) {
    try {
      const raw = await readFile(SEED_FILE, 'utf8');
      const obj = JSON.parse(raw);
      for (const [k, v] of Object.entries(obj)) cache.set(k, v);
    } catch { /* no seed bundled */ }
  }
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await mkdir(CACHE_DIR, { recursive: true });
      const obj = {};
      for (const [k, v] of cache.entries()) obj[k] = v;
      await writeFile(STORE_FILE, JSON.stringify(obj));
    } catch { /* non-fatal */ }
  }, 400);
}

// ------------------------------------------------------------- upstream queue
let lastCallAt = 0;
let queue = Promise.resolve();

function upstream(url, ttlMs) {
  const key = 'GET ' + url;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) {
    return Promise.resolve({ data: hit.data, stale: false, at: hit.at });
  }
  const run = async () => {
    // Re-check inside the queue: another queued call may have filled it.
    const again = cache.get(key);
    if (again && Date.now() - again.at < again.ttl) {
      return { data: again.data, stale: false, at: again.at };
    }
    const wait = Math.max(0, lastCallAt + MIN_UPSTREAM_GAP_MS - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    lastCallAt = Date.now();
    try {
      const headers = { Accept: 'application/json', 'User-Agent': 'tailhunter/1.0 (hackathon build)' };
      if (API_KEY && url.startsWith(CG)) headers['x-cg-demo-api-key'] = API_KEY;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error('upstream ' + res.status);
      const data = await res.json();
      const entry = { at: Date.now(), ttl: ttlMs, data };
      cache.set(key, entry);
      persist();
      return { data, stale: false, at: entry.at };
    } catch (err) {
      const stale = cache.get(key);
      if (stale) return { data: stale.data, stale: true, at: stale.at, error: String(err.message || err) };
      throw err;
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

// ---------------------------------------------------------------- risk model
// Transparent heuristic, documented in the README. Points add up; lower = safer.
function riskScore(p) {
  let pts = 0;
  const liq = p.liquidityUsd ?? 0;
  if (liq >= 100000) pts += 0; else if (liq >= 50000) pts += 8; else if (liq >= 25000) pts += 15; else if (liq >= 10000) pts += 25; else pts += 35;
  const ageH = p.ageHours ?? 999;
  if (ageH > 12) pts += 0; else if (ageH > 2) pts += 6; else if (ageH > 0.5) pts += 12; else pts += 20;
  const ratio = p.fdvMcapRatio;
  if (ratio == null) pts += 10; else if (ratio <= 1.5) pts += 0; else if (ratio <= 3) pts += 6; else if (ratio <= 5) pts += 12; else pts += 18;
  const vol = Math.abs(p.changeH24 ?? 0);
  if (vol <= 25) pts += 0; else if (vol <= 60) pts += 6; else if (vol <= 120) pts += 12; else pts += 18;
  const tx = p.txnsH24 || { buys: 0, sells: 0 };
  const tot = tx.buys + tx.sells;
  const sellShare = tot > 0 ? tx.sells / tot : 0.5;
  if (sellShare <= 0.5) pts += 0; else if (sellShare <= 0.65) pts += 6; else pts += 12;
  const vl = liq > 0 ? (p.volumeH24 ?? 0) / liq : 0;
  if (vl >= 0.2 && vl <= 5) pts += 0; else if (vl > 10 || vl < 0.05) pts += 8; else pts += 3;
  return Math.min(100, pts);
}
const riskBand = s => (s <= 25 ? 'LOW' : s <= 50 ? 'MED' : 'HIGH');

const FILTERS = { minLiq: 25000, maxAgeH: 24, maxFdvMcap: 3, maxRisk: 50 };

function poolFromGT(pool, included) {
  const a = pool.attributes;
  const baseId = pool.relationships?.base_token?.data?.id || '';
  const baseAddr = baseId.replace('solana_', '');
  const token = included?.tokens?.[baseAddr];
  const fdv = num(a.fdv_usd) ?? token?.fdv ?? null;
  const mcap = num(a.market_cap_usd) ?? token?.mcap ?? null;
  const created = a.pool_created_at ? Date.parse(a.pool_created_at) : null;
  const p = {
    poolAddress: a.address,
    name: a.name,
    symbol: token?.symbol || (a.name || '').split(' / ')[0],
    tokenAddress: baseAddr,
    dex: included?.dexes?.[pool.relationships?.dex?.data?.id]?.name || pool.relationships?.dex?.data?.id || '',
    priceUsd: num(a.base_token_price_usd),
    createdAt: created,
    ageHours: created ? (Date.now() - created) / 3600000 : null,
    liquidityUsd: num(a.reserve_in_usd),
    fdvUsd: fdv,
    mcapUsd: mcap,
    fdvMcapRatio: fdv && mcap ? fdv / mcap : null,
    changeH24: num(a.price_change_percentage?.h24),
    changeH1: num(a.price_change_percentage?.h1),
    volumeH24: num(a.volume_usd?.h24),
    txnsH24: a.transactions?.h24 ? { buys: a.transactions.h24.buys || 0, sells: a.transactions.h24.sells || 0, buyers: a.transactions.h24.buyers || 0, sellers: a.transactions.h24.sellers || 0 } : null,
    gtScore: token?.gtScore ?? null,
  };
  p.riskScore = riskScore(p);
  p.risk = riskBand(p.riskScore);
  p.passes = (p.liquidityUsd ?? 0) >= FILTERS.minLiq
    && (p.ageHours ?? 999) < FILTERS.maxAgeH
    && (p.fdvMcapRatio == null || p.fdvMcapRatio < FILTERS.maxFdvMcap)
    && p.riskScore <= FILTERS.maxRisk;
  return p;
}

function num(v) { const n = v == null ? null : Number(v); return n == null || Number.isNaN(n) ? null : n; }

function indexIncluded(json) {
  const tokens = {}, dexes = {};
  for (const inc of json.included || []) {
    if (inc.type === 'token') tokens[inc.attributes.address] = {
      symbol: inc.attributes.symbol, name: inc.attributes.name,
      fdv: num(inc.attributes.fdv_usd), mcap: num(inc.attributes.market_cap_usd),
      gtScore: num(inc.attributes.gt_score),
    };
    if (inc.type === 'dex') dexes[inc.id] = { name: inc.attributes.name };
  }
  return { tokens, dexes };
}

// ------------------------------------------------------------- screener logic
async function getScreener() {
  // The raw new_pools feed is dominated by seconds-old dust pools; trending_pools
  // adds young pools that already attracted real liquidity. Same filters apply to
  // the union — the gate, not the source, decides what passes.
  // Partial success beats a blank desk: one rate-limited page must not 502
  // the whole screener when the other pages (or the seed snapshot) are usable.
  const settled = await Promise.allSettled([
    upstream(`${GT}/networks/solana/new_pools?include=base_token,quote_token,dex&page=1`, 180000),
    upstream(`${GT}/networks/solana/new_pools?include=base_token,quote_token,dex&page=2`, 180000),
    upstream(`${GT}/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1`, 180000),
    upstream(`${GT}/networks/solana/trending_pools?include=base_token,quote_token,dex&page=2`, 180000),
  ]);
  const pages = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
  if (!pages.length) throw settled[0].reason;
  const pools = [];
  const seen = new Set();
  let stale = false, at = 0;
  for (const pg of pages) {
    stale = stale || pg.stale; at = Math.max(at, pg.at);
    const inc = indexIncluded(pg.data);
    for (const raw of pg.data.data || []) {
      if (seen.has(raw.attributes.address)) continue;
      seen.add(raw.attributes.address);
      pools.push(poolFromGT(raw, inc));
    }
  }
  // Passing pools first (the desk's shortlist), then by liquidity.
  pools.sort((x, y) => (Number(y.passes) - Number(x.passes)) || ((y.liquidityUsd || 0) - (x.liquidityUsd || 0)));
  return { pools, stale, at, filters: FILTERS };
}

// ----------------------------------------------------------------- OHLCV etc
async function getOhlcv(poolAddress, timeframe, aggregate, limit) {
  const url = `${GT}/networks/solana/pools/${poolAddress}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd`;
  const r = await upstream(url, 300000);
  const list = r.data?.data?.attributes?.ohlcv_list || [];
  const candles = list.map(c => ({ t: c[0] * 1000, o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] })).sort((a, b) => a.t - b.t);
  return { candles, stale: r.stale, at: r.at };
}

async function getTokenDetail(poolAddress) {
  const scr = await getScreener();
  let pool = scr.pools.find(p => p.poolAddress === poolAddress);
  if (!pool) {
    const r = await upstream(`${GT}/networks/solana/pools/${poolAddress}?include=base_token,quote_token,dex`, 180000);
    pool = poolFromGT(r.data.data, indexIncluded(r.data));
  }
  const [ohlcv, tokenRaw] = await Promise.all([
    getOhlcv(poolAddress, 'minute', 5, 120),
    pool.tokenAddress
      ? upstream(`${GT}/networks/solana/tokens/${pool.tokenAddress}`, 600000).catch(() => null)
      : Promise.resolve(null),
  ]);
  const ta = tokenRaw?.data?.data?.attributes || null;
  const checks = buildChecks(pool, ta);
  return { pool, candles: ohlcv.candles, stale: scr.stale || ohlcv.stale, at: Math.max(scr.at, ohlcv.at), checks,
    token: ta ? { name: ta.name, symbol: ta.symbol, imageUrl: ta.image_url || null, gtScore: num(ta.gt_score), totalSupply: ta.total_supply || null, website: ta.websites?.[0] || null } : null };
}

function buildChecks(pool, ta) {
  const out = [];
  const push = (level, label) => out.push({ level, label });
  push(pool.liquidityUsd >= 25000 ? 'ok' : 'bad', `Liquidity ${fmtUsd(pool.liquidityUsd)} (min $25k)`);
  push(pool.ageHours > 0.5 ? 'ok' : 'warn', `Pool age ${pool.ageHours == null ? 'n/a' : pool.ageHours.toFixed(1) + 'h'} (rug window < 30m)`);
  if (pool.fdvMcapRatio == null) push('warn', 'FDV/MCap unknown — treat supply as unverified');
  else push(pool.fdvMcapRatio < 3 ? 'ok' : 'bad', `FDV/MCap ${pool.fdvMcapRatio.toFixed(1)}× (max 3×)`);
  const vol = Math.abs(pool.changeH24 ?? 0);
  push(vol <= 60 ? 'ok' : 'warn', `24h volatility ${vol.toFixed(0)}% ${vol > 120 ? '— extreme' : ''}`);
  const tx = pool.txnsH24;
  if (tx) {
    const share = tx.buys + tx.sells > 0 ? tx.sells / (tx.buys + tx.sells) : 0.5;
    push(share <= 0.5 ? 'ok' : share <= 0.65 ? 'warn' : 'bad', `Sell share 24h ${(share * 100).toFixed(0)}% (${tx.sells}/${tx.buys + tx.sells} txns)`);
  }
  if (ta && ta.gt_score != null) push(ta.gt_score >= 50 ? 'ok' : 'warn', `GeckoTerminal trust score ${Number(ta.gt_score).toFixed(0)}/100`);
  push('warn', 'Mint/freeze authority not in keyless data — verify on a Solana explorer before any real trade');
  return out;
}

// ------------------------------------------------------------------ backtest
// Frozen rule set (disclosed in UI + README — same dev-gate discipline as our
// btc-race / stocks-race bots: frozen window, net PnL + max drawdown as the gate).
const BT = { account: 1000, riskPct: 0.01, stopPct: 0.08, targetPct: 0.25, breakoutLookback: 20, entryMomentum: 0.03, feePct: 0.0025, slippagePct: 0.005, maxConcurrent: 3, timeStopH: 24, liqCapPct: 0.05 };

async function getBacktest(poolAddress) {
  const scr = await getScreener();
  const pool = scr.pools.find(p => p.poolAddress === poolAddress);
  // Frozen rule, adaptive window: mature pools get the full 7d of hourly candles;
  // younger pools fall back to 15-minute candles over the history that exists.
  // The window actually used is always reported — never padded, never fabricated.
  let { candles, stale, at } = await getOhlcv(poolAddress, 'hour', 1, 168);
  let timeframe = '1h';
  if (candles.length < 48) {
    const finer = await getOhlcv(poolAddress, 'minute', 15, 672);
    candles = finer.candles; stale = stale || finer.stale; at = Math.max(at, finer.at);
    timeframe = '15m';
  }
  const minCandles = timeframe === '1h' ? 48 : 64;
  if (candles.length < minCandles) {
    return { status: 'INSUFFICIENT_HISTORY', candles: candles.length, timeframe, note: `Pool has only ${candles.length} usable ${timeframe} candles — not enough history for a frozen-window backtest. The gate stays silent rather than inventing a verdict.`, stale, at };
  }
  const liqCap = pool?.liquidityUsd ? pool.liquidityUsd * BT.liqCapPct : Infinity;
  const riskCash = BT.account * BT.riskPct;
  const size = Math.min(riskCash / BT.stopPct, liqCap, BT.account * 0.25);
  const cost = (BT.feePct + BT.slippagePct) * 2; // round trip drag on notional
  const trades = [];
  const open = [];
  const equity = [{ t: candles[0].t, eq: BT.account }];
  let cash = BT.account;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    // exits first
    for (let j = open.length - 1; j >= 0; j--) {
      const pos = open[j];
      let exit = null, reason = null;
      if (c.l <= pos.stop) { exit = pos.stop; reason = 'stop'; }
      else if (c.h >= pos.target) { exit = pos.target; reason = 'target'; }
      else if ((c.t - pos.entryT) / 3600000 >= BT.timeStopH) { exit = c.c; reason = 'time'; }
      if (exit != null) {
        const gross = (exit / pos.entry - 1) * pos.size;
        const pnl = gross - pos.size * cost;
        cash += pos.size + pnl;
        trades.push({ entryT: pos.entryT, exitT: c.t, entry: pos.entry, exit, size: pos.size, pnl, reason });
        open.splice(j, 1);
      }
    }
    // entries
    if (i >= BT.breakoutLookback && open.length < BT.maxConcurrent) {
      const priorHigh = Math.max(...candles.slice(i - BT.breakoutLookback, i).map(x => x.h));
      const prev = candles[i - 1];
      const momentum = prev.c > 0 ? c.c / prev.c - 1 : 0;
      const alreadyIn = open.some(p => true);
      if (!alreadyIn && c.c > priorHigh && momentum >= BT.entryMomentum && cash >= size) {
        cash -= size;
        open.push({ entryT: c.t, entry: c.c * (1 + BT.slippagePct), size, stop: c.c * (1 - BT.stopPct), target: c.c * (1 + BT.targetPct) });
      }
    }
    const mtm = open.reduce((s, p) => s + p.size * (c.c / p.entry), 0);
    equity.push({ t: c.t, eq: cash + mtm });
  }
  // close remaining at last close
  const last = candles[candles.length - 1];
  for (const pos of open) {
    const gross = (last.c / pos.entry - 1) * pos.size;
    const pnl = gross - pos.size * cost;
    cash += pos.size + pnl;
    trades.push({ entryT: pos.entryT, exitT: last.t, entry: pos.entry, exit: last.c, size: pos.size, pnl, reason: 'window-end' });
  }
  const netPnl = cash - BT.account;
  let peak = -Infinity, maxDd = 0;
  for (const e of equity) { peak = Math.max(peak, e.eq); if (peak > 0) maxDd = Math.max(maxDd, (peak - e.eq) / peak); }
  const wins = trades.filter(t => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter(t => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0));
  const result = {
    status: trades.length < 5 ? 'INSUFFICIENT_TRADES' : (netPnl > 0 && maxDd <= 0.25 ? 'PASS' : 'FAIL'),
    window: { from: candles[0].t, to: last.t, candles: candles.length, timeframe },
    trades: trades.length, wins: wins.length, winRate: trades.length ? wins.length / trades.length : 0,
    netPnl, maxDrawdown: maxDd, profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
    positionSize: size, assumptions: BT, tradeList: trades.slice(-12), stale, at,
  };
  return result;
}

// -------------------------------------------------------------------- helpers
function fmtUsd(v) {
  if (v == null) return 'n/a';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'k';
  return '$' + v.toFixed(2);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  try {
    await loadStore();
    if (url.pathname === '/api/health') {
      return send(200, { ok: true, now: Date.now(), cacheEntries: cache.size, keyless: !API_KEY });
    }
    if (url.pathname === '/api/screener') {
      const s = await getScreener();
      return send(200, { pools: s.pools, passing: s.pools.filter(p => p.passes).length, stale: s.stale, fetchedAt: s.at, filters: s.filters });
    }
    const mTok = url.pathname.match(/^\/api\/token\/([A-Za-z0-9]+)$/);
    if (mTok) return send(200, await getTokenDetail(mTok[1]));
    const mBt = url.pathname.match(/^\/api\/backtest\/([A-Za-z0-9]+)$/);
    if (mBt) return send(200, await getBacktest(mBt[1]));
    // static
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    if (rel.includes('..')) return send(400, 'bad path', 'text/plain');
    const file = join(__dir, 'public', rel);
    if (!existsSync(file)) return send(404, 'not found', 'text/plain');
    return send(200, await readFile(file), MIME[extname(file)] || 'application/octet-stream');
  } catch (err) {
    return send(502, { error: String(err.message || err) });
  }
});

server.listen(PORT, () => console.log(`TAILHUNTER on http://localhost:${PORT} (paper trading only)`));
