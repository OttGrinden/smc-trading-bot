#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const cwd = process.cwd();
const args = process.argv.slice(2);
const RUN_SCAN = args.includes('--run-scan');

// Ensure required runtime directories exist on first run
for (const dir of [
  path.join(cwd, 'trading', 'cache'),
  path.join(cwd, 'trading', 'logs'),
  path.join(cwd, 'trading', 'execution', 'portfolio'),
  path.join(cwd, 'trading', 'execution', 'orders'),
  path.join(cwd, 'trading', 'execution', 'audit'),
  path.join(cwd, 'trading', 'execution', 'decisions'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}

function ageHours(filePath) {
  try {
    const mtime = fs.statSync(filePath).mtimeMs;
    return (Date.now() - mtime) / 3_600_000;
  } catch {
    return null;
  }
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

// --- Cache staleness ---
const cacheDir = path.join(cwd, 'trading', 'cache');

const ohlcvSymbols = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB'];
const ohlcvAges = {};
for (const sym of ohlcvSymbols) {
  const p = path.join(cacheDir, `ohlcv_daily_${sym}.json`);
  const h = ageHours(p);
  if (h !== null) ohlcvAges[sym] = h;
}

const liqAge = ageHours(path.join(cacheDir, 'liq_heatmap.json'));
const posAge = ageHours(path.join(cacheDir, 'positioning_data.json'));

const btcAge = ohlcvAges['BTC'] ?? null;

let status = 'GREEN';
const warnings = [];

if (btcAge === null) {
  status = 'RED';
  warnings.push('ohlcv_daily_BTC.json missing');
} else if (btcAge > 6) {
  status = 'RED';
  warnings.push(`ohlcv_daily_BTC.json stale (${btcAge.toFixed(1)}h)`);
}

// liq_heatmap MAX_AGE_MIN=14 → warn at 20min; positioning DEFAULT_MAX_AGE=90 → warn at 100min
if (liqAge === null || liqAge > 20 / 60) {
  if (status !== 'RED') status = 'YELLOW';
  warnings.push(liqAge === null ? 'liq_heatmap.json missing' : `liq_heatmap.json stale (${(liqAge * 60).toFixed(0)}min)`);
}

if (posAge === null || posAge > 100 / 60) {
  if (status !== 'RED') status = 'YELLOW';
  warnings.push(posAge === null ? 'positioning_data.json missing' : `positioning_data.json stale (${(posAge * 60).toFixed(0)}min)`);
}

// --- Portfolio history ---
const ledgerCandidates = [
  path.join(cwd, 'trade_ledger.jsonl'),
  path.join(cwd, 'trading', 'execution', 'portfolio', 'trade_ledger.jsonl'),
];
const ledgerPath = ledgerCandidates.find(p => fs.existsSync(p)) ?? ledgerCandidates[0];
const ledger = readJsonl(ledgerPath);

const cutoff = Date.now() - 7 * 24 * 3_600_000;

const smc7d = ledger.filter(e =>
  e?.event === 'open' &&
  new Date(e.ts ?? e.timestamp).getTime() >= cutoff
).length;

const pnl7d = ledger
  .filter(e =>
    (e?.event === 'close' || e?.event === 'partial_close') &&
    typeof e?.realized_pnl_eur === 'number' &&
    new Date(e.ts ?? e.timestamp).getTime() >= cutoff
  )
  .reduce((s, e) => s + e.realized_pnl_eur, 0);

// --- Audit blocked today ---
const today = new Date().toISOString().slice(0, 10);
const auditCandidates = [
  path.join(cwd, 'logs', `audit_${today}.jsonl`),
  path.join(cwd, 'trading', 'execution', 'audit', `audit_${today}.jsonl`),
];
const auditPath = auditCandidates.find(p => fs.existsSync(p)) ?? auditCandidates[0];
const audit = readJsonl(auditPath);
const blockedToday = audit.filter(e => e?.warn === 'smc_auto_open_blocked').length;

// --- Pipeline Config Validation ---
const configWarnings = [];

// Read SCALP_ONLY_MODE from smc_scan.mjs
const smcScanPath = path.join(cwd, 'scripts', 'smc_scan.mjs');
let scalp_only_mode = null;
try {
  const smcSrc = fs.readFileSync(smcScanPath, 'utf8');
  const m = smcSrc.match(/const\s+SCALP_ONLY_MODE\s*=\s*(true|false)/);
  scalp_only_mode = m ? m[1] === 'true' : null;
  if (scalp_only_mode === null) configWarnings.push('SCALP_ONLY_MODE nicht gefunden in smc_scan.mjs');
  if (scalp_only_mode === false) configWarnings.push('SCALP_ONLY_MODE=false — Swing-Trades via auto_open AKTIV');
} catch { configWarnings.push('smc_scan.mjs nicht lesbar'); }

// Read MIN_SL_PCT from scalp_open.mjs
const scalp_open_path = path.join(cwd, 'scripts', 'execution', 'scalp_open.mjs');
let min_sl_pct = null;
try {
  const src = fs.readFileSync(scalp_open_path, 'utf8');
  const m = src.match(/const\s+MIN_SL_PCT\s*=\s*([\d.]+)/);
  min_sl_pct = m ? parseFloat(m[1]) : null;
  if (min_sl_pct === null) configWarnings.push('MIN_SL_PCT nicht gefunden in scalp_open.mjs');
  if (min_sl_pct !== null && min_sl_pct >= 0.5)
    configWarnings.push(`MIN_SL_PCT=${min_sl_pct}% — blockiert alle Scalp-Signale (Detector max ~0.45%)`);
} catch { configWarnings.push('scalp_open.mjs nicht lesbar'); }

// Read SCALP_LEVERAGE from scalp_open.mjs
let scalp_leverage = null;
try {
  const src = fs.readFileSync(scalp_open_path, 'utf8');
  const m = src.match(/const\s+SCALP_LEVERAGE\s*=\s*([\d.]+)/);
  scalp_leverage = m ? parseFloat(m[1]) : null;
} catch {}

// Read SCALP_TP_PCT from smc_scalp_detector.py (mixed config)
const scalp_det_path = path.join(cwd, 'scripts', 'smc_scalp_detector.py');
let scalp_tp = null;
let scalp_tp_display = null;
try {
  const src = fs.readFileSync(scalp_det_path, 'utf8');
  const mBtc = src.match(/'BTC':\s*([\d.]+)/);
  const mEth = src.match(/'ETH':\s*([\d.]+)/);
  const btcTp = mBtc ? parseFloat(mBtc[1]) : null;
  const ethTp = mEth ? parseFloat(mEth[1]) : null;
  scalp_tp = btcTp;
  if (btcTp !== null && ethTp !== null && btcTp !== ethTp) {
    scalp_tp_display = `BTC=${btcTp}% / ETH/SOL/BNB/XRP=${ethTp}%`;
  } else if (btcTp !== null) {
    scalp_tp_display = `${btcTp}%`;
  }
} catch {}

// --- Output ---
console.log(`\n=== Paper Runbook Health Check ===`);
console.log(`STATUS   : ${status}`);
if (warnings.length > 0) warnings.forEach(w => console.log(`  ! ${w}`));

console.log(`\nPipeline-Modus:`);
console.log(`  SCALP_ONLY_MODE : ${scalp_only_mode === null ? 'unbekannt' : scalp_only_mode ? 'AN  (nur scalp_open.mjs)' : 'AUS (Swing-auto_open aktiv!)'}`);
console.log(`  MIN_SL_PCT      : ${min_sl_pct !== null ? min_sl_pct + '%' : 'unbekannt'}`);
console.log(`  SCALP_LEVERAGE  : ${scalp_leverage !== null ? scalp_leverage + 'x' : 'unbekannt'}`);
console.log(`  SCALP_TP        : ${scalp_tp_display ?? 'unbekannt'}`);
if (configWarnings.length > 0) {
  console.log(`\nCONFIG WARNUNG:`);
  configWarnings.forEach(w => console.log(`  !! ${w}`));
  if (status !== 'RED') status = 'YELLOW';
}

console.log(`\nCache ages:`);
for (const [sym, h] of Object.entries(ohlcvAges)) {
  console.log(`  ohlcv_${sym}   : ${h.toFixed(1)}h`);
}
console.log(`  liq_heatmap  : ${liqAge !== null ? (liqAge * 60).toFixed(0) + 'min' : 'missing'}`);
console.log(`  positioning  : ${posAge !== null ? (posAge * 60).toFixed(0) + 'min' : 'missing'}`);

console.log(`\nSMC last 7d  : ${smc7d} trades opened`);
console.log(`PnL last 7d  : ${pnl7d >= 0 ? '+' : ''}${pnl7d.toFixed(2)} EUR`);
console.log(`Blocked today: ${blockedToday}`);

const summary = {
  status,
  cache: {
    ohlcv_hours: btcAge !== null ? parseFloat(btcAge.toFixed(2)) : null,
    liq_hours:   liqAge !== null ? parseFloat(liqAge.toFixed(2)) : null,
    pos_hours:   posAge !== null ? parseFloat(posAge.toFixed(2)) : null,
  },
  smc_7d: smc7d,
  pnl_7d_eur: parseFloat(pnl7d.toFixed(2)),
  blocked_today: blockedToday,
};
console.log('\n' + JSON.stringify(summary));

// --- Optional scan ---
if (RUN_SCAN) {
  if (status === 'RED') {
    if (btcAge === null) {
      console.log('\n--run-scan skipped: STATUS=RED (ohlcv_daily_BTC.json missing)');
      process.exit(1);
    }
    // smc_scan.mjs runs ohlcv_fetcher as Step 1 — no pre-refresh needed here
    console.log('\nSTATUS=RED — smc_scan will refresh stale caches as Step 1');
  }
  const scanPath = path.join(cwd, 'scripts', 'smc_scan.mjs');
  console.log(`\nRunning scan: node ${scanPath}`);

  // Slim output filter — suppress noisy but non-actionable lines
  const SUPPRESS_INFO = new Set([
    'scan_step_start', 'scan_step_done',
    'ohlcv_fetcher_nothing_to_fetch',
    'positioning_fetched', 'positioning_done',
    'liq_heatmap_cached', 'liq_heatmap_done',
    'level_armed_waiting', 'level_entry_summary',
    'smc_state_summary', 'smc_monitoring',
    'macro_regime_read', 'thesis_expiry_done',
    'scalp_skip_rr',
    'liq_heatmap_start',
    'position_held_outside_candidates',
    'position_held_direction_watch',
  ]);
  const result = spawnSync(process.execPath, [scanPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const scanLines = [
    ...(result.stdout?.toString('utf8') ?? '').split('\n'),
    ...(result.stderr?.toString('utf8') ?? '').split('\n'),
  ];
  for (const line of scanLines) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (o.gate_fail !== undefined) continue;
      if (o.info && SUPPRESS_INFO.has(o.info)) continue;
    } catch {}
    process.stdout.write(t + '\n');
  }

  // --- Mark-to-market: update open positions with current heatmap prices ---
  try {
    const liqPath   = path.join(cacheDir, 'liq_heatmap.json');
    const statePath = path.join(cwd, 'trading', 'execution', 'portfolio', 'portfolio_state.json');
    if (fs.existsSync(liqPath) && fs.existsSync(statePath)) {
      const liq   = JSON.parse(fs.readFileSync(liqPath, 'utf8'));
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (Array.isArray(state.open_positions) && state.open_positions.length > 0) {
        let updated = false;
        const now = new Date().toISOString();
        for (const pos of state.open_positions) {
          const entry = liq[pos.symbol];
          if (!entry?.current_price) continue;
          const newUsd = entry.current_price;
          // Simple EUR conversion: use entry EUR/USD ratio as proxy (no live FX needed)
          const entryRatio = pos.entry_price_eur && pos.entry_price_usd
            ? pos.entry_price_eur / pos.entry_price_usd : null;
          const newEur = entryRatio ? +(newUsd * entryRatio).toFixed(6) : pos.mark_price_eur;
          const dirFactor = pos.side === 'short' ? -1 : 1;
          const pnlEur = entryRatio
            ? +((newEur - pos.entry_price_eur) * dirFactor * pos.quantity).toFixed(4)
            : 0;
          pos.mark_price_usd    = newUsd;
          pos.mark_price_eur    = newEur;
          pos.unrealized_pnl_eur = pnlEur;
          pos.mark_source       = 'liq_heatmap';
          pos.mark_updated_at   = now;
          updated = true;
        }
        if (updated) {
          // Recompute portfolio-level unrealized PnL, gross_exposure and NAV
          const totalUnrealized = state.open_positions
            .reduce((s, p) => s + (p.unrealized_pnl_eur ?? 0), 0);
          const totalCommitted = state.open_positions
            .reduce((s, p) => s + (p.margin_eur != null ? p.margin_eur : (p.notional_eur ?? 0)), 0);
          state.unrealized_pnl  = +totalUnrealized.toFixed(4);
          state.gross_exposure  = +(totalCommitted + totalUnrealized).toFixed(4);
          state.net_exposure    = state.gross_exposure;
          state.equity_nav      = +(state.cash + totalCommitted + totalUnrealized).toFixed(4);
          state.last_updated_at = now;
          fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
          process.stderr.write(JSON.stringify({
            info: 'mark_to_market_ok',
            positions: state.open_positions.map(p => ({
              symbol: p.symbol, mark_usd: p.mark_price_usd, unrealized_eur: p.unrealized_pnl_eur,
            })),
            equity_nav: state.equity_nav,
          }) + '\n');
        }
      }
    }
  } catch (e) {
    process.stderr.write(JSON.stringify({ warn: 'mark_to_market_failed', detail: e.message }) + '\n');
  }

  // --- SL enforcement: run portfolio_engine with fresh heatmap prices, no new allocations ---
  try {
    const liqPath   = path.join(cacheDir, 'liq_heatmap.json');
    const statePath = path.join(cwd, 'trading', 'execution', 'portfolio', 'portfolio_state.json');
    if (fs.existsSync(liqPath) && fs.existsSync(statePath)) {
      const liq   = JSON.parse(fs.readFileSync(liqPath, 'utf8'));
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (Array.isArray(state.open_positions) && state.open_positions.length > 0) {
        const now = new Date().toISOString();
        const portfolioMarks = {};
        for (const [sym, entry] of Object.entries(liq)) {
          if (entry?.current_price) {
            portfolioMarks[sym] = { price_usd: entry.current_price, source: 'liq_heatmap', fetched_at: now, available: true };
          }
        }
        const slRunLog = {
          run_id:            `sl_check_${Date.now()}`,
          run_at:            now,
          long_candidates:   [],
          short_candidates:  [],
          portfolio_marks:   portfolioMarks,
        };
        const tmpDir      = path.join(cwd, 'trading', 'execution', 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const runLogPath  = path.join(tmpDir, `sl_run_log_${Date.now()}.json`);
        const emptyDecPath = path.join(tmpDir, 'empty_decisions.json');
        fs.writeFileSync(runLogPath,   JSON.stringify(slRunLog));
        fs.writeFileSync(emptyDecPath, JSON.stringify([]));
        const enginePath = path.join(cwd, 'scripts', 'execution', 'portfolio', 'portfolio_engine.mjs');
        const engResult = spawnSync(process.execPath, [enginePath, '--run-log', runLogPath, '--decisions', emptyDecPath, '--post-sl-block-hours', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
        const ENG_SUPPRESS = new Set(['position_held_outside_candidates', 'position_held_direction_watch']);
        for (const line of (engResult.stderr?.toString('utf8') ?? '').split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try { const o = JSON.parse(t); if (o.info && ENG_SUPPRESS.has(o.info)) continue; } catch {}
          process.stderr.write(t + '\n');
        }
        try { fs.unlinkSync(runLogPath); } catch {}
      }
    }
  } catch (e) {
    process.stderr.write(JSON.stringify({ warn: 'sl_engine_error', detail: e.message }) + '\n');
  }

  process.exit(result.status ?? 0);
}

process.exit(status === 'RED' ? 1 : 0);
