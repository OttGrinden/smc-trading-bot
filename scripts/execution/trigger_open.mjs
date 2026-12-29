#!/usr/bin/env node
/**
 * trigger_open.mjs — Arm a price-triggered order.
 *
 * Fires when price crosses the trigger level:
 *   SHORT: current_price <= trigger_price  (price fell through the trigger)
 *   LONG:  current_price >= trigger_price  (price rose through the trigger)
 *
 * On trigger (in trigger_check.mjs):
 *   1. thesis_reviewer is called (unless --bypass-reviewer)
 *   2. auto_open.mjs is called if reviewer approves (or bypass active)
 *
 * Usage:
 *   node trigger_open.mjs --symbol ETH --side short --score 9 \
 *     --trigger-price 1470 --reason "Score 9 IDM: buy wall bypass" \
 *     [--expires-days 3] [--bypass-reviewer] [--bypass-ceiling8] \
 *     [--note "free-text context"]
 *
 *   --expires-days  default 3; max 14
 *   --bypass-reviewer  skip thesis_reviewer on trigger (immediate fill)
 *   --bypass-ceiling8  pass --bypass-direction-flip-ceiling8 to auto_open
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const __dirname   = dirname(fileURLToPath(import.meta.url));
const TRADING_DIR = resolve(__dirname, '..', '..', 'trading');
const TRIGGER_PATH = join(TRADING_DIR, 'execution', 'trigger_orders.json');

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

const args          = parseArgs(process.argv.slice(2));
const symbol        = args.symbol       ? String(args.symbol).toUpperCase() : null;
const side          = args.side         ? String(args.side).toLowerCase()   : null;
const score         = args.score        ? parseInt(args.score, 10)          : null;
const triggerPrice  = args.triggerPrice ? parseFloat(args.triggerPrice)     : null;
const reason        = args.reason       ? String(args.reason)               : null;
const expiresDays   = args.expiresDays  ? Math.min(parseInt(args.expiresDays, 10), 14) : 3;
const bypassReviewer = args.bypassReviewer === true || args.bypassReviewer === 'true';
const bypassCeiling8 = args.bypassCeiling8 === true || args.bypassCeiling8 === 'true';
const note          = args.note         ? String(args.note)                 : null;
const category      = args.category     ? String(args.category).toLowerCase() : 'crypto';

// ─── Validation ───────────────────────────────────────────────────────────────

const errors = [];
if (!symbol)                                        errors.push('--symbol is required');
if (!side || !['long', 'short'].includes(side))     errors.push('--side must be "long" or "short"');
if (score == null || isNaN(score) || score < 8)     errors.push('--score must be integer ≥ 8');
if (triggerPrice == null || isNaN(triggerPrice) || triggerPrice <= 0)
                                                    errors.push('--trigger-price must be a positive number');
if (!reason)                                        errors.push('--reason is required');

if (errors.length) {
  for (const e of errors) process.stderr.write(`error: ${e}\n`);
  process.stderr.write(
    'usage: node trigger_open.mjs --symbol ETH --side short --score 9 ' +
    '--trigger-price 1470 --reason "..." [--expires-days 3] [--bypass-reviewer] [--bypass-ceiling8]\n'
  );
  process.exit(1);
}

// ─── Load existing triggers ───────────────────────────────────────────────────

let triggers = [];
if (existsSync(TRIGGER_PATH)) {
  try { triggers = JSON.parse(readFileSync(TRIGGER_PATH, 'utf8')); } catch { triggers = []; }
}
if (!Array.isArray(triggers)) triggers = [];

// ─── Build new trigger ────────────────────────────────────────────────────────

const id = `trigger_${Date.now()}_${randomBytes(3).toString('hex')}`;
const triggerDirection = side === 'short' ? 'at_or_below' : 'at_or_above';
const expiresAt = new Date(Date.now() + expiresDays * 24 * 3_600_000).toISOString();

const entry = {
  id,
  symbol,
  side,
  score,
  reason,
  category,
  trigger_price_usd:  triggerPrice,
  trigger_direction:  triggerDirection,
  bypass_reviewer:    bypassReviewer,
  bypass_ceiling8:    bypassCeiling8,
  created_at:         new Date().toISOString(),
  expires_at:         expiresAt,
  status:             'armed',
  triggered_at:       null,
  note:               note ?? null,
};

triggers.push(entry);

// ─── Save ─────────────────────────────────────────────────────────────────────

const dir = dirname(TRIGGER_PATH);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
writeFileSync(TRIGGER_PATH, JSON.stringify(triggers, null, 2) + '\n', 'utf8');

process.stdout.write(JSON.stringify({
  status:            'armed',
  id,
  symbol,
  side,
  score,
  trigger_price_usd: triggerPrice,
  trigger_direction: triggerDirection,
  expires_at:        expiresAt,
  bypass_reviewer:   bypassReviewer,
  bypass_ceiling8:   bypassCeiling8,
  note:              note ?? null,
}) + '\n');

process.stderr.write(JSON.stringify({
  info:              'trigger_armed',
  id,
  symbol,
  side,
  score,
  trigger_price_usd: triggerPrice,
  trigger_direction: triggerDirection,
  expires_at:        expiresAt,
}) + '\n');
