#!/usr/bin/env node
/**
 * Auto Open — fully automatic position open for Claude-researched setups.
 *
 * Looks up the current cache price automatically, derives SL + notional from
 * score, enforces all policies (cash floor, max positions, blocked symbols),
 * and routes through the full Paper Broker lifecycle — no manual price entry needed.
 *
 * Usage:
 *   node auto_open.mjs --symbol SMCI --side long  --score 8 --reason "earnings_beat_aug11"
 *   node auto_open.mjs --symbol SOFI --side short --score 7 --reason "momentum_short_thesis"
 *
 * Optional:
 *   --category    stock | crypto  (default: stock)
 *   --notional-eur <EUR>          override position size (default: score-based)
 *   --dry-run                     no writes
 */

import fs                    from 'node:fs';
import path                  from 'node:path';
import { spawnSync }         from 'node:child_process';
import { fileURLToPath }     from 'node:url';

import {
  loadOrInit, save, recompute, appendHistory, appendLedger,
  usdToEur, EUR_USD_RATE, _setTestPaths,
} from './portfolio/portfolio_state.mjs';
import { PaperBroker } from './paper_broker.mjs';
import { auditLog }    from './audit_log.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(__dirname, '../../trading/cache');

// ─── Structural TP via SMC pivot analysis ────────────────────────────────────
// Calls structural_tp.py; falls back silently to fixed TP on any failure.
// Principle: TP of a LONG = nearest Supply Zone (swing high) above entry
//            TP of a SHORT = nearest Demand Zone (swing low) below entry

function getStructuralTp(sym, side, entryPriceUsd, slPct) {
  const script = path.join(__dirname, '../structural_tp.py');
  if (!fs.existsSync(script)) return null;
  try {
    const result = spawnSync('python', [
      script,
      '--symbol', sym,
      '--side',   side,
      '--entry',  String(entryPriceUsd),
      '--sl-pct', String(slPct),
    ], { encoding: 'utf8', timeout: 6000 });
    if (result.status !== 0 || !result.stdout?.trim()) return null;
    const parsed = JSON.parse(result.stdout.trim());
    if (!parsed.available) return null;
    return parsed; // { available, tp_price_usd, tp_pct, rr, source }
  } catch {
    return null;
  }
}

// ─── Score → execution params (from CLAUDE.md leverage table) ────────────────

// leverage derived from execution rules leverage table (SL distance → max leverage):
// ≤2% → 20x | ≤3% → 15x | ≤4% → 12x | ≤5% → 10x | ≤7% → 7x | ≤10% → 5x | >10% → 3x
// notional_pct = margin (% of NAV); actual market exposure = margin × leverage
const SCORE_PARAMS = {
  10: { sl_pct: 2.0, leverage: 20, notional_pct: 0.05, take_profit_pct: 20, early_tp_pct: 8, breakeven_trigger_pct: 8, trailing_stop_distance_pct: 5 },
  9:  { sl_pct: 1.5, leverage: 20, notional_pct: 0.05, take_profit_pct: 8,  early_tp_pct: 3, breakeven_trigger_pct: 3, trailing_stop_distance_pct: 2 },
  8:  { sl_pct: 3.3, leverage: 12, notional_pct: 0.05, take_profit_pct: 18, early_tp_pct: 7, breakeven_trigger_pct: 8, trailing_stop_distance_pct: 5 },
  7:  { sl_pct: 5.0, leverage:  7, notional_pct: 0.03, take_profit_pct: null, early_tp_pct: null, breakeven_trigger_pct: null },
  6:  { sl_pct: 5.0, leverage:  7, notional_pct: 0.03, take_profit_pct: null, early_tp_pct: null, breakeven_trigger_pct: null },
};

// ─── CLI parsing ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return args;
}

const args     = parseArgs(process.argv.slice(2));
const symbol   = args.symbol   ? String(args.symbol).toUpperCase() : null;
const side     = args.side     ? String(args.side).toLowerCase()   : null;
const score    = args.score    ? parseInt(args.score, 10)          : null;
const reason   = args.reason   ? String(args.reason)               : null;
const category = args.category ? String(args.category).toLowerCase() : 'stock';
const sector   = args.sector   ? String(args.sector).toLowerCase() : null;
const dryRun   = args.dryRun === true || args.dryRun === 'true';
const tStark   = args.tStark === true || args.tStark === 'true';
const notionalOverride = args.notionalEur ? parseFloat(args.notionalEur) : null;
const priceUsdOverride = args.priceUsd   ? parseFloat(args.priceUsd)   : null;
const bypassCeiling8   = args.bypassDirectionFlipCeiling8 === true || args.bypassDirectionFlipCeiling8 === 'true';
const statePath        = args.statePath ? String(args.statePath) : null;
const runId    = `auto_${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '_')}`;

// Test isolation: --state-path redirects reads/writes to a scratch file (use with --dry-run).
if (statePath != null) {
  _setTestPaths({ state: statePath, history: statePath + '.hist.jsonl', ledger: statePath + '.ledger.jsonl' });
}

// ─── Validation ───────────────────────────────────────────────────────────────

const errors = [];
if (!symbol)                                              errors.push('--symbol is required');
if (!side || !['long', 'short'].includes(side))           errors.push('--side must be "long" or "short"');
if (score == null || isNaN(score))                        errors.push('--score is required (integer 6–10)');
else if (score < 6 || score > 10)                         errors.push('--score must be 6–10 (below 6 = not tradeable)');
else if (score < 9 && !(score === 8 && typeof reason === 'string' && reason.startsWith('heatmap_')))
                                                          errors.push(`--score ${score} too low for auto_open — Score ≥ 9 required (Score 8 = monitoring only); exception: heatmap_ entries allowed at Score 8`);
else if (side === 'long' && score < 8)                    errors.push('--score for LONG must be ≥ 8 (LONG min-score policy — requires K=ja catalyst)');
if (side === 'long' && sector === 'ai_infrastructure')    errors.push('LONG ai_infrastructure blocked — sector WR 0%, -134 EUR over 5 trades; use SHORT side or wait for sector recovery');
if (!reason)                                              errors.push('--reason is required');
if (!['stock', 'crypto'].includes(category))              errors.push('--category must be "stock" or "crypto"');

if (errors.length) {
  for (const e of errors) process.stderr.write(`error: ${e}\n`);
  process.stderr.write(
    'usage: node auto_open.mjs --symbol SMCI --side long --score 8 --reason "earnings_beat"\n' +
    '       [--category stock|crypto] [--notional-eur 92] [--dry-run]\n'
  );
  process.exit(1);
}

// ─── Price lookup ─────────────────────────────────────────────────────────────

function lookupStockPrice(sym) {
  const files = fs.readdirSync(CACHE_DIR)
    .filter(f => f.startsWith('stocks_') && f.endsWith('.json'))
    .sort();
  if (!files.length) return null;
  const latest = path.join(CACHE_DIR, files[files.length - 1]);
  const data   = JSON.parse(fs.readFileSync(latest, 'utf8'));
  const quotes = data.quotes;
  const arr    = Array.isArray(quotes) ? quotes : Object.values(quotes || {});
  const entry  = arr.find(q => q && q.symbol === sym);
  if (!entry) return null;
  return { price_usd: entry.price_usd, source: files[files.length - 1], change_pct: entry.change_pct };
}

function lookupCryptoPrice(sym) {
  // 1) positioning_data.json — mark_price_usd is the most recent live price
  const posCachePath = path.join(CACHE_DIR, 'positioning_data.json');
  if (fs.existsSync(posCachePath)) {
    try {
      const pos    = JSON.parse(fs.readFileSync(posCachePath, 'utf8'));
      const symPos = pos[sym] || pos[sym?.toUpperCase()];
      if (symPos?.mark_price_usd) return { price_usd: symPos.mark_price_usd, source: 'positioning_cache' };
    } catch { /* fall through */ }
  }
  // 2) indicator_cache.json — RSI entry implies a recent price was fetched
  const cachePath = path.join(CACHE_DIR, 'indicator_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const entry = cache[sym];
      if (entry?.mark_price_usd) return { price_usd: entry.mark_price_usd, source: 'indicator_cache' };
    } catch { /* fall through */ }
  }
  // 3) ohlcv_daily_<SYM>.json — last candle close (covers all SMC symbols)
  const ohlcvPath = path.join(CACHE_DIR, `ohlcv_daily_${sym.toUpperCase()}.json`);
  if (fs.existsSync(ohlcvPath)) {
    try {
      const candles = JSON.parse(fs.readFileSync(ohlcvPath, 'utf8'));
      const arr = Array.isArray(candles) ? candles : (candles.ohlcv ?? []);
      const last = arr[arr.length - 1];
      if (last?.close) return { price_usd: last.close, source: 'ohlcv_daily_cache' };
    } catch { /* fall through */ }
  }
  return null;
}

const priceInfo = priceUsdOverride
  ? { price_usd: priceUsdOverride, source: 'price_usd_override' }
  : category === 'stock' ? lookupStockPrice(symbol) : lookupCryptoPrice(symbol);

if (!priceInfo || !priceInfo.price_usd) {
  process.stderr.write(JSON.stringify({
    error:    'price_not_found',
    symbol,
    category,
    detail:   `No cache price found for ${symbol}. Run scan.mjs first or use manual_open.mjs with --price-usd.`,
  }) + '\n');
  process.exit(1);
}

const priceUsd = priceInfo.price_usd;

// ─── Policy lookups ───────────────────────────────────────────────────────────

const state        = loadOrInit();
const nav          = state.equity_nav;
const scoreParams              = SCORE_PARAMS[score];
const stopLossPct              = scoreParams.sl_pct;
const breakevenTriggerPct      = scoreParams.breakeven_trigger_pct;

const isHeatmapEntry = typeof reason === 'string' && reason.startsWith('heatmap_');
// LONG heatmap entries exit via trailing stop + breakeven (open-ended reward).
// SHORT entries and SMC entries use a fixed structural TP.
const isHeatmapLong  = isHeatmapEntry && side === 'long';

// Structural TP: skip for heatmap LONG (trailing stop handles exit).
const structTp = isHeatmapLong ? null : getStructuralTp(symbol, side, priceUsd, stopLossPct);

// Partial TP: active for shorts and SMC entries; heatmap LONG uses trailing stop only.
let tp1Pct, tp2Pct, tpSource, tp1PriceUsd, tp2PriceUsd, tp1Source, tp2Source;
if (structTp) {
  tp1Pct      = +structTp.tp_pct.toFixed(2);
  tp2Pct      = structTp.tp2_available ? +structTp.tp2_pct.toFixed(2) : scoreParams.take_profit_pct;
  tpSource    = structTp.source;
  tp1PriceUsd = structTp.tp_price_usd;
  tp2PriceUsd = structTp.tp2_available ? structTp.tp2_price_usd : null;
  tp1Source   = structTp.source;
  tp2Source   = structTp.tp2_available ? structTp.tp2_source : 'fixed_score';
} else if (!isHeatmapLong) {
  tp1Pct      = scoreParams.early_tp_pct;
  tp2Pct      = scoreParams.take_profit_pct;
  tpSource    = 'early_derisk_score';
  tp1PriceUsd = null;
  tp2PriceUsd = null;
  tp1Source   = 'early_derisk_score';
  tp2Source   = 'fixed_score';
} else {
  tpSource    = 'trailing_stop';
}
const takeProfitPct = isHeatmapLong ? null : tp2Pct;
const hasPartialTp  = !isHeatmapLong;
const trailingStopDistancePct = scoreParams.trailing_stop_distance_pct ?? null;
// Thesis windows by signal type (tStark bypasses; Score 10 = no boundary):
// heatmap_* → Score 8: 5d | Score 9: 7d
// smc_detector (reason starts "Score N") → 7d
// sweep_reversal_4h (LONG) → 2d  (combined mode: 1H entry, backtest optimal hold=24b=24h, 2d gives room)
// sweep_reversal_4h_short (SHORT) → 10d (backtest: avg hold 2.6d, optimal max 72b=12d)
// sweep_reversal_1h → 2d  |  sweep_reversal_1h_short → 3d
// level_entry → 10d  |  other Score 9 catalyst → 14d
// Score 8 non-heatmap → 14d  |  tStark → null  |  Score 10 → null
const isSweepReversal4hShort = typeof reason === 'string' && reason.includes('sweep_reversal_4h_short');
const isSweepReversal1hShort = typeof reason === 'string' && reason.includes('sweep_reversal_1h_short');
const isSweepReversal4h      = typeof reason === 'string' && reason.includes('sweep_reversal_4h') && !isSweepReversal4hShort;
const isSweepReversal1h      = typeof reason === 'string' && reason.includes('sweep_reversal_1h') && !isSweepReversal1hShort;
const isSweepReversal        = isSweepReversal4h || isSweepReversal4hShort || isSweepReversal1h || isSweepReversal1hShort;
const isSmcEntry             = typeof reason === 'string' && /^Score \d/.test(reason) && !isSweepReversal;
const isLevelEntry           = typeof reason === 'string' && reason.startsWith('level_');
const _thesisDays = tStark || score >= 10 ? null
  : score === 9 ? (isHeatmapEntry ? 7 : isSweepReversal4hShort ? 10 : isSweepReversal4h ? 2 : isSweepReversal1hShort ? 3 : isSweepReversal1h ? 2 : isSmcEntry ? 7 : isLevelEntry ? 10 : 14)
  : /* score 8 */ (isHeatmapEntry ? 5 : isSweepReversal4hShort ? 10 : isSweepReversal4h ? 2 : isSweepReversal1hShort ? 3 : isSweepReversal1h ? 2 : 14);
const thesisValidUntil = _thesisDays != null
  ? new Date(Date.now() + _thesisDays * 24 * 3_600_000).toISOString()
  : null;
const leverageMultiplier       = scoreParams.leverage ?? 1;
const marginEur                = notionalOverride ?? +(nav * scoreParams.notional_pct).toFixed(2);
const notionalEur              = +(marginEur * leverageMultiplier).toFixed(2);

// sl_not_before: stocks use yesterday's close as mark → cache lags AH/pre-market.
// Always grant 28h grace for stocks so the SL is evaluated against the real next-day close.
const slNotBefore = category === 'stock'
  ? new Date(Date.now() + 28 * 3_600_000).toISOString()
  : null;

// ─── Policy gates ─────────────────────────────────────────────────────────────

const policyErrors = [];

// Gate 1: Max positions (swing only — ob_scalp positions use a separate 2-slot limit)
const MAX_POSITIONS = 5;
const swingPositions = state.open_positions.filter(p => p.strategy !== 'ob_scalp');
if (swingPositions.length >= MAX_POSITIONS) {
  policyErrors.push(`max_positions_reached: ${swingPositions.length}/${MAX_POSITIONS} open — close a position first`);
}

// Gate 2: Cash floor (20% NAV) — deducts margin only (leveraged notional stays as market exposure)
const CASH_FLOOR_PCT = 0.20;
const cashAfter = state.cash - marginEur;
if (cashAfter < nav * CASH_FLOOR_PCT) {
  policyErrors.push(
    `cash_floor_violated: cash after open would be ${cashAfter.toFixed(0)} EUR ` +
    `(${(cashAfter / nav * 100).toFixed(1)}%), floor is ${(CASH_FLOOR_PCT * 100)}% of NAV (${(nav * CASH_FLOOR_PCT).toFixed(0)} EUR)`
  );
}

// Gate 3: Blocked symbols
const now = new Date();
const blocked = (state.blocked_symbols || []).find(b =>
  b.symbol === symbol && b.side === side &&
  (b.blocked_until == null || new Date(b.blocked_until) > now)
);
if (blocked) {
  // Score ≥ 9 auto-bypasses ceiling8-type blocks (direction_flip or policy_violation).
  // These blocks stem from prior ≤8-score signals; a fully-validated Score 9 conviction
  // is not revenge trading and must not be blocked by an inferior prior signal.
  // The --bypass-direction-flip-ceiling8 flag is defense-in-depth (caller may set it too),
  // but Score ≥ 9 triggers the bypass unconditionally — no flag required.
  const isCeiling8Block = /direction_flip.*ceiling8/i.test(blocked.reason ?? '')
    || /policy_violation_score8/i.test(blocked.reason ?? '');
  const shouldBypass = isCeiling8Block && (score >= 9 || bypassCeiling8);
  if (shouldBypass) {
    process.stderr.write(JSON.stringify({
      info:         'policy_gate_ceiling8_bypass',
      symbol, side, score,
      block_reason: blocked.reason,
      bypass_trigger: score >= 9 ? 'score_gte_9' : 'explicit_flag',
      note:         'ceiling8-type block overridden by Score 9+ conviction',
    }) + '\n');
  } else {
    policyErrors.push(`symbol_blocked: ${symbol} ${side} — reason: ${blocked.reason}` +
      (blocked.blocked_until ? ` until ${blocked.blocked_until}` : ' (permanent)'));
  }
}

// Gate 4: Duplicate position
if (state.open_positions.some(p => p.symbol === symbol && p.side === side)) {
  policyErrors.push(`position_already_open: ${symbol} ${side}`);
}

// Gate 5: R/R ≥ 2.0 for heatmap SHORT entries only (G7-equivalent)
// LONG heatmap entries skip this gate — trailing stop gives open-ended reward (inherently > 2.0).
// smc_detector.py enforces G7 internally — only heatmap signals lack this check.
if (isHeatmapEntry && !isHeatmapLong) {
  if (!structTp) {
    policyErrors.push(`rr_gate_failed: no structural TP found for ${symbol} — cannot verify R/R ≥ 2.0 (G7)`);
  } else if (structTp.rr < 2.0) {
    policyErrors.push(`rr_gate_failed: R/R ${structTp.rr.toFixed(2)} < 2.0 (G7 minimum) — nearest S/R too close to entry`);
  }
}

// Gate 6: SL cooldown — no re-entry within 6h of a stop_loss_hit on same symbol+side
{
  const SL_COOLDOWN_HOURS = 6;
  const ledgerPath = path.join(__dirname, '../../trading/execution/portfolio/trade_ledger.jsonl');
  if (fs.existsSync(ledgerPath)) {
    try {
      const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
      const cutoff = new Date(Date.now() - SL_COOLDOWN_HOURS * 3_600_000);
      let recentSLEvent = null;
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 300); i--) {
        try {
          const e = JSON.parse(lines[i]);
          if (e.event === 'close' && e.symbol === symbol && e.side === side &&
              e.reason === 'stop_loss_hit' && new Date(e.ts) > cutoff) {
            recentSLEvent = e;
            break;
          }
        } catch { /* skip malformed line */ }
      }
      if (recentSLEvent) {
        const hrsAgo   = ((Date.now() - new Date(recentSLEvent.ts).getTime()) / 3_600_000).toFixed(1);
        const unblockAt = new Date(new Date(recentSLEvent.ts).getTime() + SL_COOLDOWN_HOURS * 3_600_000)
          .toISOString().slice(0, 16).replace('T', ' ');
        policyErrors.push(
          `sl_cooldown: ${symbol} ${side} SL hit ${hrsAgo}h ago — cooldown ${SL_COOLDOWN_HOURS}h, re-entry blocked until ${unblockAt} UTC`
        );
      }
    } catch { /* non-fatal: if ledger unreadable, skip cooldown check */ }
  }
}

if (policyErrors.length) {
  for (const e of policyErrors) process.stderr.write(JSON.stringify({ error: 'policy_gate_failed', detail: e }) + '\n');
  process.exit(1);
}

// ─── Dry-run ─────────────────────────────────────────────────────────────────

if (dryRun) {
  process.stdout.write(JSON.stringify({
    dry_run:         true,
    status:          'would_open',
    symbol, side, score, reason, category,
    price_usd:       priceUsd,
    price_source:    priceInfo.source,
    entry_price_eur: +usdToEur(priceUsd).toFixed(4),
    notional_eur:    notionalEur,
    stop_loss_pct:   stopLossPct,
    sl_level_usd:    side === 'long'
      ? +(priceUsd * (1 - stopLossPct / 100)).toFixed(4)
      : +(priceUsd * (1 + stopLossPct / 100)).toFixed(4),
    sl_not_before:         slNotBefore,
    take_profit_pct:       takeProfitPct,
    tp_source:             tpSource,
    ...(structTp ? { tp_price_usd: structTp.tp_price_usd, tp_rr: structTp.rr } : {}),
    ...(hasPartialTp ? {
      tp1_pct:          tp1Pct,
      tp2_pct:          tp2Pct,
      ...(tp1PriceUsd != null ? { tp1_price_usd: tp1PriceUsd } : {}),
      ...(tp2PriceUsd != null ? { tp2_price_usd: tp2PriceUsd } : {}),
      tp1_quantity_pct: 0.5,
      tp2_quantity_pct: 0.5,
      tp1_hit:          false,
      tp2_hit:          false,
      tp1_source:       tp1Source,
      tp2_source:       tp2Source,
    } : {}),
    breakeven_trigger_pct: breakevenTriggerPct,
    state_after: {
      equity_nav:           nav,
      cash:                 +cashAfter.toFixed(2),
      cash_pct:             +(cashAfter / nav * 100).toFixed(1),
      open_positions_count: state.open_positions.length + 1,
    },
  }, null, 2) + '\n');
  process.exit(0);
}

// ─── Live path ───────────────────────────────────────────────────────────────

const entryPriceEur = +usdToEur(priceUsd).toFixed(8);
const quantity      = +(notionalEur / entryPriceEur).toFixed(8);
const orderAction   = side === 'long' ? 'buy' : 'sell_short';

const broker = new PaperBroker();

const intent = {
  symbol, side,
  direction:  side === 'long' ? 'LONG' : 'SHORT',
  price_usd:  priceUsd,
  intent_id:  `intent_auto_open_${symbol}_${Date.now()}`,
  category:   category === 'stock' ? 'Stock' : 'Crypto',
  sector:     sector,
  change_pct: priceInfo.change_pct ?? 0,
  volume_usd: 0, rank: 0, score, risk: null, technical: null,
};

const decision = {
  decision_id:     `dec_auto_open_${symbol}_${Date.now()}`,
  decided_at:      new Date().toISOString(),
  intent_id:       intent.intent_id,
  symbol, side,
  execution_ready: true,
  blocked_reasons: [],
  gate_result:     { gate_passed: true, blocked_reasons: [], placeholder_checks: [], checks: [] },
};

const order = broker.placeOrder(intent, decision, {
  action: 'open', order_action: orderAction,
  quantity, notional_eur: notionalEur, run_id: runId,
});

broker.fillOrder(order, priceUsd, { reason: `auto_open_${reason}` });

appendLedger({
  ts:              new Date().toISOString(),
  event:           'open',
  run_id:          runId,
  order_id:        order.order_id,
  symbol, side, quantity,
  entry_price_eur: entryPriceEur,
  notional_eur:    notionalEur,
  stop_loss_pct:   stopLossPct,
  reason,
  manual:          false,
  auto_score:      score,
});

auditLog('portfolio_position_auto_opened', {
  symbol, side, score, quantity, entry_price_eur: entryPriceEur,
  notional_eur: notionalEur, reason, order_id: order.order_id, run_id: runId,
});

state.open_positions.push({
  symbol,
  asset_type:         category === 'stock' ? 'stock' : 'crypto',
  side,
  quantity,
  notional_eur:       notionalEur,
  entry_price_usd:    priceUsd,
  entry_price_eur:    entryPriceEur,
  mark_price_usd:     priceUsd,
  mark_price_eur:     entryPriceEur,
  unrealized_pnl_eur: 0,
  stop_loss_pct:      stopLossPct,
  ...(slNotBefore != null ? { sl_not_before: slNotBefore } : {}),
  ...(takeProfitPct != null ? { take_profit_pct: takeProfitPct } : {}),
  tp_source:          tpSource,
  ...(structTp ? { tp_price_usd: structTp.tp_price_usd, tp_rr: structTp.rr } : {}),
  ...(hasPartialTp ? {
    tp1_pct:          tp1Pct,
    tp2_pct:          tp2Pct,
    ...(tp1PriceUsd != null ? { tp1_price_usd: tp1PriceUsd } : {}),
    ...(tp2PriceUsd != null ? { tp2_price_usd: tp2PriceUsd } : {}),
    tp1_quantity_pct: 0.5,
    tp2_quantity_pct: 0.5,
    tp1_hit:          false,
    tp2_hit:          false,
    tp1_source:       tp1Source,
    tp2_source:       tp2Source,
  } : {}),
  ...(breakevenTriggerPct != null ? { breakeven_trigger_pct: breakevenTriggerPct, peak_pnl_pct: 0, breakeven_activated: false } : {}),
  ...(trailingStopDistancePct != null ? { trailing_stop_distance_pct: trailingStopDistancePct } : {}),
  ...(thesisValidUntil != null ? { thesis_valid_until: thesisValidUntil, thesis_status: 'active' } : {}),
  ...(tStark ? { t_stark: true } : {}),
  leverage:           leverageMultiplier,
  margin_eur:         marginEur,
  entry_timestamp:    new Date().toISOString(),
  entry_run_id:       runId,
  strategy:           'auto_open',
  auto_score:         score,
  thesis:             `${side} ${symbol} — score${score}: ${reason}`,
  decision_source: {
    decision_id:         decision.decision_id,
    intent_id:           intent.intent_id,
    confidence:          score / 10,
    technical_alignment: score >= 9 ? 'confirmed' : score >= 8 ? 'partial' : 'weak',
    risk_tier:           score >= 9 ? 'A' : score >= 7 ? 'B' : 'C',
  },
  order_id:           order.order_id,
});

state.last_updated_at = new Date().toISOString();
state.last_run_id     = runId;
recompute(state);
save(state);

appendHistory({
  ts:                   new Date().toISOString(),
  run_id:               runId,
  event:                'auto_open',
  symbol, side, score, reason,
  entry_price_usd:      priceUsd,
  notional_eur:         notionalEur,
  equity_nav:           state.equity_nav,
  cash:                 state.cash,
  gross_exposure:       state.gross_exposure,
  open_positions_count: state.open_positions.length,
});

process.stdout.write(JSON.stringify({
  status:          'opened',
  symbol, side, score, reason, category,
  price_usd:       priceUsd,
  price_source:    priceInfo.source,
  entry_price_eur: entryPriceEur,
  quantity,
  notional_eur:    notionalEur,
  stop_loss_pct:   stopLossPct,
  sl_level_usd:    side === 'long'
    ? +(priceUsd * (1 - stopLossPct / 100)).toFixed(4)
    : +(priceUsd * (1 + stopLossPct / 100)).toFixed(4),
  sl_not_before:   slNotBefore,
  take_profit_pct: takeProfitPct,
  tp_source:       tpSource,
  ...(structTp ? { tp_price_usd: structTp.tp_price_usd, tp_rr: structTp.rr } : {}),
  ...(hasPartialTp ? {
    tp1_pct:          tp1Pct,
    tp2_pct:          tp2Pct,
    ...(tp1PriceUsd != null ? { tp1_price_usd: tp1PriceUsd } : {}),
    ...(tp2PriceUsd != null ? { tp2_price_usd: tp2PriceUsd } : {}),
    tp1_quantity_pct: 0.5,
    tp2_quantity_pct: 0.5,
    tp1_hit:          false,
    tp2_hit:          false,
    tp1_source:       tp1Source,
    tp2_source:       tp2Source,
  } : {}),
  order_id:        order.order_id,
  run_id:          runId,
  portfolio: {
    equity_nav:           state.equity_nav,
    cash:                 state.cash,
    cash_pct:             +(state.cash / state.equity_nav * 100).toFixed(1),
    open_positions_count: state.open_positions.length,
    realized_pnl:         state.realized_pnl,
  },
}, null, 2) + '\n');
