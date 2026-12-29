#!/usr/bin/env node
/**
 * trigger_check.mjs — Check armed trigger orders against current prices.
 *
 * Called as a soft step in smc_scan.mjs after ohlcv_fetch.
 * Can also be run standalone: node scripts/trigger_check.mjs
 *
 * For each armed trigger:
 *   1. Expire if past expires_at
 *   2. Look up current price (positioning_data → ohlcv_daily fallback)
 *   3. Check trigger condition (at_or_below / at_or_above)
 *   4. If fired:
 *      a. Call thesis_reviewer (unless bypass_reviewer=true)
 *      b. If approved (or bypassed): call auto_open.mjs
 *      c. Mark trigger as triggered / reviewer_blocked
 *   5. Save updated trigger_orders.json
 *
 * Exit: always 0 (fail-soft)
 * stdout: NDJSON summary lines
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { spawnSync }     from 'child_process';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname    = dirname(fileURLToPath(import.meta.url));
const TRADING_DIR  = resolve(__dirname, '..', 'trading');
const CACHE_DIR    = join(TRADING_DIR, 'cache');
const TRIGGER_PATH = join(TRADING_DIR, 'execution', 'trigger_orders.json');
const AUTO_OPEN    = join(__dirname, 'execution', 'auto_open.mjs');
const REVIEWER     = join(__dirname, 'thesis_reviewer.mjs');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function loadTriggers() {
  if (!existsSync(TRIGGER_PATH)) return [];
  try {
    const data = JSON.parse(readFileSync(TRIGGER_PATH, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function saveTriggers(triggers) {
  try { writeFileSync(TRIGGER_PATH, JSON.stringify(triggers, null, 2) + '\n', 'utf8'); }
  catch (e) { process.stderr.write(JSON.stringify({ warn: 'trigger_save_failed', detail: e.message }) + '\n'); }
}

function lookupPrice(symbol) {
  // 1. positioning_data.json (freshest mark price)
  const posPath = join(CACHE_DIR, 'positioning_data.json');
  if (existsSync(posPath)) {
    try {
      const pos = JSON.parse(readFileSync(posPath, 'utf8'));
      const sym = pos[symbol] || pos[symbol?.toUpperCase()];
      if (sym?.mark_price_usd) return { price_usd: sym.mark_price_usd, source: 'positioning_cache' };
    } catch { /* fall through */ }
  }
  // 2. ohlcv_daily_<SYM>.json last candle close
  const ohlcvPath = join(CACHE_DIR, `ohlcv_daily_${symbol.toUpperCase()}.json`);
  if (existsSync(ohlcvPath)) {
    try {
      const candles = JSON.parse(readFileSync(ohlcvPath, 'utf8'));
      const arr = Array.isArray(candles) ? candles : (candles.ohlcv ?? []);
      const last = arr[arr.length - 1];
      if (last?.close) return { price_usd: last.close, source: 'ohlcv_daily_close' };
    } catch { /* fall through */ }
  }
  return null;
}

function callReviewer(trigger, currentPrice) {
  const signal = {
    symbol:      trigger.symbol,
    score:       trigger.score,
    side:        trigger.side,
    entry_price: currentPrice,
    reason:      trigger.reason,
  };
  const rv = spawnSync(process.execPath, [
    REVIEWER, '--signal', JSON.stringify(signal),
  ], { encoding: 'utf8', timeout: 90_000, maxBuffer: 1 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });

  if (rv.error || rv.status !== 0) {
    return { approved: false, confidence: 1, reason: 'reviewer_spawn_failed' };
  }
  try { return JSON.parse(rv.stdout?.trim() ?? '{}'); }
  catch { return { approved: false, confidence: 1, reason: 'reviewer_parse_failed' }; }
}

function callAutoOpen(trigger) {
  const aoArgs = [
    AUTO_OPEN,
    '--symbol',   trigger.symbol,
    '--side',     trigger.side,
    '--score',    String(trigger.score),
    '--reason',   trigger.reason + ' [trigger_order]',
    '--category', trigger.category ?? 'crypto',
  ];
  if (trigger.bypass_ceiling8) aoArgs.push('--bypass-direction-flip-ceiling8');

  const ao = spawnSync(process.execPath, aoArgs, {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  });

  if (ao.error || ao.status !== 0) {
    return { success: false, detail: ao.error?.message ?? `exit ${ao.status}` };
  }
  try { return { success: true, result: JSON.parse(ao.stdout?.trim() ?? '{}') }; }
  catch { return { success: true, result: {} }; }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

const triggers = loadTriggers();
if (!triggers.length) {
  process.stdout.write(JSON.stringify({ info: 'trigger_check', armed: 0, fired: 0 }) + '\n');
  process.exit(0);
}

const now     = new Date();
let   changed = false;
const summary = { armed: 0, expired: 0, fired: 0, blocked: 0 };

for (const t of triggers) {
  if (t.status !== 'armed') continue;

  // 1. Expiry check
  if (t.expires_at && new Date(t.expires_at) <= now) {
    t.status = 'expired';
    changed  = true;
    summary.expired++;
    process.stdout.write(JSON.stringify({
      warn:       'trigger_expired',
      id:         t.id,
      symbol:     t.symbol,
      side:       t.side,
      expires_at: t.expires_at,
    }) + '\n');
    continue;
  }

  summary.armed++;

  // 2. Price lookup
  const priceInfo = lookupPrice(t.symbol);
  if (!priceInfo) {
    process.stderr.write(JSON.stringify({
      warn:   'trigger_no_price',
      id:     t.id,
      symbol: t.symbol,
      note:   'no price available — skipping this run',
    }) + '\n');
    continue;
  }

  const currentPrice = priceInfo.price_usd;
  const conditionMet =
    t.trigger_direction === 'at_or_below' ? currentPrice <= t.trigger_price_usd :
    t.trigger_direction === 'at_or_above' ? currentPrice >= t.trigger_price_usd :
    false;

  process.stderr.write(JSON.stringify({
    info:              'trigger_check_tick',
    id:                t.id,
    symbol:            t.symbol,
    side:              t.side,
    trigger_price_usd: t.trigger_price_usd,
    current_price_usd: currentPrice,
    trigger_direction: t.trigger_direction,
    condition_met:     conditionMet,
    price_source:      priceInfo.source,
  }) + '\n');

  if (!conditionMet) continue;

  // 3. Condition met — fire
  t.triggered_at = now.toISOString();
  t.triggered_at_price = currentPrice;
  changed = true;
  summary.fired++;

  process.stdout.write(JSON.stringify({
    info:              'trigger_fired',
    id:                t.id,
    symbol:            t.symbol,
    side:              t.side,
    score:             t.score,
    trigger_price_usd: t.trigger_price_usd,
    current_price_usd: currentPrice,
    bypass_reviewer:   t.bypass_reviewer,
  }) + '\n');

  // 4. thesis_reviewer (unless bypassed)
  let reviewerApproved = true;
  let reviewResult     = null;
  if (!t.bypass_reviewer) {
    reviewResult = callReviewer(t, currentPrice);
    reviewerApproved = reviewResult.approved === true;
    process.stdout.write(JSON.stringify({
      info:       'trigger_reviewer_result',
      id:         t.id,
      symbol:     t.symbol,
      approved:   reviewerApproved,
      confidence: reviewResult.confidence,
      reason:     reviewResult.reason,
    }) + '\n');
  }

  if (!reviewerApproved) {
    t.status = 'reviewer_blocked';
    t.reviewer_reason = reviewResult?.reason ?? null;
    summary.blocked++;
    process.stdout.write(JSON.stringify({
      warn:   'trigger_reviewer_blocked',
      id:     t.id,
      symbol: t.symbol,
      reason: reviewResult?.reason,
    }) + '\n');
    continue;
  }

  // 5. auto_open
  const aoResult = callAutoOpen(t);
  if (aoResult.success) {
    t.status = 'triggered';
    process.stdout.write(JSON.stringify({
      info:   'trigger_auto_open_success',
      id:     t.id,
      symbol: t.symbol,
      side:   t.side,
      result: aoResult.result,
    }) + '\n');
  } else {
    t.status = 'auto_open_failed';
    t.auto_open_error = aoResult.detail;
    process.stdout.write(JSON.stringify({
      warn:   'trigger_auto_open_failed',
      id:     t.id,
      symbol: t.symbol,
      detail: aoResult.detail,
    }) + '\n');
  }
}

if (changed) saveTriggers(triggers);

process.stdout.write(JSON.stringify({
  info:    'trigger_check_summary',
  armed:   summary.armed,
  expired: summary.expired,
  fired:   summary.fired,
  blocked: summary.blocked,
}) + '\n');
