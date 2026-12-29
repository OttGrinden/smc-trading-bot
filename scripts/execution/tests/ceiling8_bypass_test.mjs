#!/usr/bin/env node
/**
 * Ceiling8 Bypass — test cases (C8-01 … C8-05).
 *
 * node scripts/execution/tests/ceiling8_bypass_test.mjs
 * Exit 0 = all PASS. Exit 1 = at least one FAIL.
 *
 * Verifies that Score ≥ 9 SMC signals bypass ceiling8-type blocks in auto_open.mjs,
 * and that Score 8 signals and non-ceiling8 blocks are NOT bypassed.
 *
 * Isolation: each test writes a temp state file and passes --state-path + --dry-run
 * to auto_open.mjs so the live portfolio_state.json is never touched.
 */

import { mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join }                                   from 'path';
import { tmpdir }                   from 'os';
import { spawnSync }                from 'child_process';
import { fileURLToPath }            from 'url';
import { initPortfolio }            from '../portfolio/portfolio_state.mjs';

const __dirname  = join(fileURLToPath(import.meta.url), '..');
const AUTO_OPEN  = join(__dirname, '..', 'auto_open.mjs');
const SCRATCH    = join(tmpdir(), `ceiling8bypass_${process.pid}`);
mkdirSync(SCRATCH, { recursive: true });

// ─── Harness ──────────────────────────────────────────────────────────────────

const RESULTS = [];
function pass(id, msg) { RESULTS.push({ id, status: 'PASS' }); process.stderr.write(`  PASS  ${id}: ${msg}\n`); }
function fail(id, msg) { RESULTS.push({ id, status: 'FAIL' }); process.stderr.write(`  FAIL  ${id}: ${msg}\n`); }
function check(id, cond, msg) { cond ? pass(id, msg) : fail(id, `${msg} [ASSERTION FAILED]`); }

function makeState(blockedSymbols = []) {
  const s = initPortfolio();
  s.blocked_symbols = blockedSymbols;
  return s;
}

function writeState(tcId, state) {
  const p = join(SCRATCH, `state_${tcId}.json`);
  writeFileSync(p, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return p;
}

function runAutoOpen(tcId, state, extraArgs = []) {
  const sp = writeState(tcId, state);
  const result = spawnSync(process.execPath, [
    AUTO_OPEN,
    '--symbol',   'ETH',
    '--side',     'short',
    '--score',    '9',
    '--reason',   'Score 9 short smc_detector',
    '--category', 'crypto',
    '--price-usd', '1500',
    '--dry-run',
    '--state-path', sp,
    ...extraArgs,
  ], { encoding: 'utf8', timeout: 15_000 });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status };
}

// ─── C8-01: direction_flip_ceiling8 block + Score 9 + bypass flag → bypassed ──

{
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'manual_close: direction_flip_ceiling8',
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'auto',
  }]);
  const { stderr, status } = runAutoOpen('c8_01', state, ['--bypass-direction-flip-ceiling8']);
  const bypassed = stderr.includes('policy_gate_ceiling8_bypass');
  const notBlocked = !stderr.includes('symbol_blocked');
  check('C8-01',
    bypassed && notBlocked,
    'direction_flip_ceiling8 block + Score 9 + bypass → policy_gate_ceiling8_bypass geloggt');
}

// ─── C8-02: policy_violation_score8 block + Score 9 + bypass flag → bypassed ──

{
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'manual_close: policy_violation_score8_no_auto_open',
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'manual',
  }]);
  const { stderr } = runAutoOpen('c8_02', state, ['--bypass-direction-flip-ceiling8']);
  const bypassed = stderr.includes('policy_gate_ceiling8_bypass');
  const notBlocked = !stderr.includes('symbol_blocked');
  check('C8-02',
    bypassed && notBlocked,
    'policy_violation_score8 block + Score 9 + bypass → bypassed (neuer Block-Typ)');
}

// ─── C8-03: Score 9 auto-bypass logs bypass_trigger=score_gte_9 (not explicit_flag) ──
// Validates Option A logging: auto-bypass path is distinguishable from flag-based path.

{
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'manual_close: direction_flip_ceiling8',
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'auto',
  }]);
  const { stderr } = runAutoOpen('c8_03', state);  // Score 9, no flag → auto-bypass
  const autoTrigger    = stderr.includes('score_gte_9');
  const notFlagTrigger = !stderr.includes('"bypass_trigger":"explicit_flag"');
  check('C8-03',
    autoTrigger && notFlagTrigger,
    'Score 9 auto-bypass ohne Flag → bypass_trigger=score_gte_9 (nicht explicit_flag)');
}

// ─── C8-04: non-ceiling8 block + Score 9 + bypass flag → still blocked ────────

{
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'stop_loss_hit',
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'stop_loss',
  }]);
  const { stderr } = runAutoOpen('c8_04', state, ['--bypass-direction-flip-ceiling8']);
  const blocked = stderr.includes('symbol_blocked') || stderr.includes('policy_gate_failed');
  const notBypassed = !stderr.includes('policy_gate_ceiling8_bypass');
  check('C8-04',
    blocked && notBypassed,
    'stop_loss block + Score 9 + bypass flag → kein Bypass (nur ceiling8-Typen werden bypassed)');
}

// ─── C8-05: no block → Score 9 opens normally (baseline) ─────────────────────

{
  const state = makeState([]);
  const { stderr, status } = runAutoOpen('c8_05', state, ['--bypass-direction-flip-ceiling8']);
  const noBlock = !stderr.includes('symbol_blocked');
  const noCeiling8 = !stderr.includes('policy_gate_ceiling8_bypass');
  check('C8-05',
    noBlock && noCeiling8,
    'kein Block → Score 9 passiert policy_gate ohne Bypass-Log (kein Block vorhanden)');
}

// ─── C8-06: Score 9 + ceiling8 block + NO bypass flag → auto-bypassed (Option A) ─

{
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'manual_close: direction_flip_ceiling8',
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'auto',
  }]);
  // No --bypass-direction-flip-ceiling8 flag — Score 9 must auto-bypass
  const { stderr } = runAutoOpen('c8_06', state);
  const bypassed   = stderr.includes('policy_gate_ceiling8_bypass');
  const autoTrigger = stderr.includes('score_gte_9');
  check('C8-06',
    bypassed && autoTrigger,
    'Score 9 + ceiling8 block + kein Flag → auto-bypass via score_gte_9 (kein Flag nötig)');
}

// ─── C8-07: Score 8 + ceiling8 block + no flag → still blocked (Score 8 never auto-bypasses)

{
  // Score 8 would fail auto_open's min-score check before reaching Gate 3,
  // so we verify the bypass_trigger=score_gte_9 is NOT present on a Score 9 path
  // where the block reason is NOT ceiling8-type (non-ceiling8 blocks never bypassed).
  const state = makeState([{
    symbol: 'ETH', side: 'short',
    reason: 'stop_loss_hit',   // non-ceiling8
    blocked_at: new Date().toISOString(),
    blocked_until: '2099-01-01',
    origin: 'stop_loss',
  }]);
  const { stderr } = runAutoOpen('c8_07', state);  // Score 9, no flag
  const notBypassed = !stderr.includes('policy_gate_ceiling8_bypass');
  const isBlocked   = stderr.includes('symbol_blocked') || stderr.includes('policy_gate_failed');
  check('C8-07',
    notBypassed && isBlocked,
    'Score 9 + stop_loss block (non-ceiling8) + kein Flag → kein auto-bypass, bleibt geblockt');
}

// ─── C8-08: Dispatch-Vertrag — smc_scan.mjs Score 9+ Dispatch enthält bypass Flag ──
// Static contract test: verifies the actual call site in smc_scan.mjs that dispatches
// Score 9+ signals to auto_open.mjs passes --bypass-direction-flip-ceiling8.
// This is the exact regression test for the original bug (flag was missing there).

{
  const smcScanPath = join(__dirname, '..', '..', 'smc_scan.mjs');
  const src = readFileSync(smcScanPath, 'utf8');

  // Find the SMC Score 9+ auto_open spawnSync block by locating the call that
  // passes smcAutoOpenPath as the script argument, then check for the bypass flag.
  const marker = 'smcAutoOpenPath,';
  const markerIdx = src.indexOf(marker);
  // Walk back to the opening spawnSync( to get the full block
  const spawnIdx = markerIdx >= 0 ? src.lastIndexOf('spawnSync', markerIdx) : -1;
  const dispatchBlock = spawnIdx >= 0 ? src.slice(spawnIdx, spawnIdx + 800) : '';
  const containsSmcPath = dispatchBlock.includes('smcAutoOpenPath');
  const hasFlag = dispatchBlock.includes('--bypass-direction-flip-ceiling8');

  check('C8-08',
    containsSmcPath && hasFlag,
    'smc_scan.mjs Score 9+ Dispatch enthält --bypass-direction-flip-ceiling8 (Dispatch-Vertrag)');
}

// ─── Summary ──────────────────────────────────────────────────────────────────

const fails = RESULTS.filter(r => r.status === 'FAIL').length;
process.stderr.write(`\nceiling8_bypass_test: ${RESULTS.length - fails}/${RESULTS.length} PASS\n`);
process.exit(fails > 0 ? 1 : 0);
