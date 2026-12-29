# Trading System Handover — SMC Crypto Bot

**Code version:** commit `fa4ae58` ("refine risk params: tighter SL, faster stagnation exits, stricter FNG filter")  
**Document date:** 2026-12-17  
**Execution mode:** VIRTUAL (paper trading only — no real money, no live orders)

---

## Deutsche Zusammenfassung

Dieser Bot handelt Krypto-Perpetual-Futures (simuliert) auf Basis von Smart-Money-Concepts (SMC). Er läuft als Node.js/Python-Pipeline auf einem Windows-PC. Jeder Scan dauert ~5–10 Sekunden und wird entweder manuell oder per Cron-Job alle 5 Minuten ausgelöst. Drei Signalpfade generieren Scores (1–10): der tägliche BOS+IDM-Pfad, ein Swing-Reversal-Pfad auf 4H/1H-Kerzen und ein Fibonacci-882-Level-Pfad. Score ≥ 9 löst nach einem KI-Review (Claude Haiku) automatisch eine Paper-Order aus. Score 8 wird nur geloggt. Das Portfolio startete mit 1 000 EUR (virtuell), hat nach 54 abgeschlossenen Paper-Trades einen NAV von ca. 875 EUR (−12,4 %) und ist aktuell nicht profitabel.

---

## 1. Overview

### One-page summary (plain language)

The bot monitors six crypto symbols on Bitunix futures markets. Every scan fetches fresh OHLCV candles and orderbook data, then passes each symbol through a chain of filters. If a symbol scores high enough (≥ 9 out of 10), an AI model checks for orderbook conflicts and, if approved, writes a simulated paper order to a local JSON file. No real money moves.

Three independent signal generators feed the same execution gate:
1. **smc_detector** — daily chart BOS + intraday IDM sweep
2. **sweep_reversal** — 4H or 1H pin-bar at a swept daily pivot low/high
3. **level_entry** — Fibonacci 88.2% retracement of a 4H BOS, triggered by a 15m LSOB sweep

### Mermaid flow diagram

```mermaid
flowchart TD
    A[paper_runbook.mjs\nhealth check] --> B[ohlcv_fetcher.mjs\nfetch OHLCV]
    B --> C[positioning_fetcher.mjs\nfunding / OI]
    C --> D[liq_heatmap.mjs\norderbook walls]
    D --> E[level_entry.py\nFib 882 signals — collect only]
    E --> F{regime_filter.py\nFNG + ATR gate}
    F -->|RED — abort| Z[no trade]
    F -->|GREEN| G[smc_detector.py\nScore 1–10 per symbol]
    G --> H[bidirectional_conflict_filter\nScore 9 wins vs Score 8]
    H --> I[level_conflict_filter\nSMC signal suppresses opposite level signal]
    I --> J{Score ≥ 9?}
    J -->|Score 8| K[monitoring log only]
    J -->|Score ≥ 9| L[thesis_reviewer.mjs\nClaude Haiku LLM gate]
    L -->|approved| M[auto_open.mjs\npolicy gate 1–6]
    L -->|rejected| Z
    M -->|all gates pass| N[paper_broker.mjs\npaper order written]
    M -->|gate fails| Z
    N --> O[portfolio_state.json\nportfolio updated]
    P[thesis_expiry_check.mjs\n4 auto-exit triggers] --> Q{trigger fired?}
    Q -->|yes| R[manual_close.mjs\npaper close]
    Q -->|no| S[position held]
```

---

## 2. Market and Data

### Exchange and market type
- **Exchange:** Bitunix (virtual/paper; no live API calls for order placement)
- **Market type:** Perpetual futures (simulated margin accounting)
- **Mode:** `EXECUTION_MODE = virtual` — no live orders ever sent

### Symbols

| Scan path | Symbols |
|-----------|---------|
| smc_detector + sweep_reversal | BTC, ETH, BNB, SOL, XRP, TAO |
| level_entry | BTC, ETH, BNB, SOL, XRP, TAO |
| liq_heatmap | BTC, ETH, XRP, SOL, BNB |
| heatmap_trader | DISABLED in current version |
| macro_trader | DISABLED in current version |

Symbols are hard-coded constants (`SMC_SYMBOLS` in `scripts/smc_detector.py:49` and `scripts/level_entry.py:52`).

### Timeframes and purpose

| Timeframe | Bars fetched | Purpose |
|-----------|-------------|---------|
| Daily | 200 | BOS detection, EMA(200), pivot fractals, regime ATR |
| 4H | 100 | Sweep-reversal detection, OB identification, intraday IDM |
| 1H | ≥ 30 | Sweep-reversal confirmation, IDM intraday sweep, structural TP |
| 15m | ≥ 10 | LSOB sweep confirmation (level_entry G10 gate) |

The detector synthesizes a "live" forming 4H candle from 1H bars (`smc_detector.py:144–172`). This allows detection of IDM sweeps that happen before the 4H candle closes.

### Data source
- **OHLCV:** Bitunix public REST API via `ohlcv_fetcher.mjs` → cached as `trading/cache/ohlcv_daily_<SYM>.json` etc.
- **Orderbook / liquidity walls:** Bitunix orderbook snapshot via `liq_heatmap.mjs` → `trading/cache/liq_heatmap.json`
- **Positioning (funding / L/S ratio):** Bitunix via `positioning_fetcher.mjs` → `trading/cache/positioning_data.json`
- **Fear & Greed Index:** `https://api.alternative.me/fng/?limit=1&format=json` (fetched live each scan by `regime_filter.py`)

### Candle status
- Daily / 4H / 1H / 15m: **closed candles** only, except the synthesized live 4H (explicitly flagged `is_live: true` in output)
- History needed: 200 daily bars minimum; 100 × 4H; 30 × 1H; 10 × 15m

---

## 3. Indicators and Signals

### 3a. EMA (Exponential Moving Average)

| Path | Period | Timeframe | File:line | Role |
|------|--------|-----------|-----------|------|
| smc_detector daily | 200 | Daily | `smc_detector.py:51,194–202` | Decision: G2 gate (price side of EMA200) |
| sweep_reversal | 50 | 4H | `smc_detector.py:61,395–402` | Decision: G2 gate (capped to Score 8 if below) |
| sweep_reversal 1H | 50 | 1H | `smc_detector.py:81` | Decision: G2 gate on 1H |
| level_entry | 200 | Daily | `level_entry.py:65` | Decision: G3 gate (LONG only above EMA200) |

**Formula (all paths):**
```
seed_EMA = mean(first N closes)
k = 2 / (N + 1)
EMA_i = close_i × k + EMA_{i-1} × (1 − k)
```
Implemented in pure Python without numpy/pandas (`smc_detector.py:194–202`).

### 3b. ATR (Average True Range)

- **Period:** 14 (`regime_filter.py:45`)
- **Smoothing:** Wilder (`regime_filter.py:52–80`): seed = mean of first 14 TR, then `ATR = (ATR × 13 + TR) / 14`
- **True Range:** `max(H−L, |H−prev_C|, |L−prev_C|)`
- **Role (decision):** Gate in `regime_filter.py` — if `ATR(14) / current_price < 0.015` (1.5%), regime = RED, entire scan aborted.

### 3c. Pivot fractals (5-bar)

**Formula:** candle `i` is a swing high if `high[i] > high[j]` for all `j` in `[i−2, i−1, i+1, i+2]`; swing low analogous.
- **Daily:** `PIVOT_LEN = 2` → 5-bar window (`smc_detector.py:52`)
- **sweep_reversal 4H:** uses daily pivots as reference levels (not 4H fractals)
- **level_entry daily:** `PIVOT_LEN_D = 2`; 4H/1H: `PIVOT_LEN_HTF = 3` → 7-bar (`level_entry.py:63–64`)

### 3d. BOS (Break of Structure)

**Definition (daily path):** a candle body closes above the most recent swing high (bullish BOS) or below the most recent swing low (bearish BOS). (`smc_detector.py:226–253`)

A wick cross is NOT sufficient. Only the close is checked.

### 3e. IDM (Inducement)

The most recent opposite-direction pivot between H1 (the pivot that was broken) and the BOS candle. If none, falls back to the most recent opposite pivot before H1. (`smc_detector.py:256–303`)

### 3f. IDM Sweep

**Daily path:** any candle in `[IDM_idx+1 : BOS_idx+1]` whose wick crosses the IDM level. (`smc_detector.py:306–326`)

**Intraday 4H path:** any 4H candle after the BOS timestamp (including the synthesized live 4H) whose wick crosses the IDM level. (`smc_detector.py:329–356`)

### 3g. OTE Zone (Optimal Trade Entry)

Fibonacci retracement of the Origin → H1 swing:
```
OTE_low  = Origin + 0.618 × (H1 − Origin)   [LONG]
OTE_high = Origin + 0.786 × (H1 − Origin)   [LONG]
```
(`smc_detector.py:360–382`, constants `OTE_LOW_FIB=0.618`, `OTE_HIGH_FIB=0.786`)

Scoring: price inside OTE zone = G5 (+1). Used as a TP target signal. Not a mandatory entry requirement in the daily path.

### 3h. Order Block (OB)

**sweep_reversal path:** the last bearish 4H candle before the sweep candle (searched back 10 bars). (`smc_detector.py:457–465`)  
**G5:** current price inside `[ob_low, ob_high]`.

### 3i. Sweep-reversal pin-bar

**Formula:**
```
close_pos      = (close − low) / (high − low)              [LONG]
close_pos_bear = (high − close) / (high − low)             [SHORT]
```
G1 passes if `close_pos ≥ 0.70`. (`smc_detector.py:67–73,473–482`)

Code comment: "0.70 maximises expectancy (+0.417%/trade)" from backtest.

### 3j. Fibonacci 88.2% level (level_entry)

```
fib_882 = H1 − 0.882 × (H1 − Origin)   [LONG]
fib_882 = H1 + 0.882 × (Origin − H1)   [SHORT]
```
(`level_entry.py:56`, `FIB_882 = 0.882`)

### 3k. Fear & Greed Index (FNG)

- Source: `alternative.me/fng/` (live HTTP call each scan)
- Role (decision filter):
  - FNG < 5 → regime RED, scan aborts (`regime_filter.py:42–43`)
  - FNG 5–80 → both directions allowed
  - FNG > 80 → LONG_ONLY direction filter
  - FNG ≤ 25 → LONG signals suppressed in smc_scan.mjs SMC dispatch (`smc_scan.mjs:412–413`)

---

## 4. Entry Rules

### Order of evaluation (each scan)

1. **Health check** (`paper_runbook.mjs`) — abort if `ohlcv_daily_BTC.json` > 6h old.
2. **OHLCV fetch** — refresh all cache files.
3. **Regime gate** (`regime_filter.py`) — ATR(14) ≥ 1.5% AND FNG ≥ 5. If RED: scan aborts, no trades.
4. **smc_detector** — compute scores for all symbols.
5. **Bidirectional conflict filter** — if the same symbol has signals on both sides:
   - Score 9 vs. Score 8: Score 9 side passes; Score 8 side is suppressed.
   - Score 8 vs. Score 8 or Score 9 vs. Score 9: both suppressed.
   (`smc_scan.mjs:172–226`)
6. **FNG LONG suppression** — if FNG ≤ 25, any LONG Score ≥ 9 is dropped. (`smc_scan.mjs:415–426`)
7. **Score gate** — Score 8: monitoring log only. Score ≥ 9: proceed to thesis_reviewer.
8. **thesis_reviewer** (`thesis_reviewer.mjs`) — Claude Haiku LLM call. Rejects if:
   - Large buy wall (SHORT) or sell wall (LONG) blocks the TP path (> $3M within 1%)
   - `G7=False` or `RR < 1.5`
   - Funding rate > 0.08%/8h against trade direction
9. **auto_open.mjs policy gates** — six sequential gates:
   - Gate 1: max 5 open swing positions (`auto_open.mjs:267–271`)
   - Gate 2: cash floor ≥ 20% NAV after margin deduction (`auto_open.mjs:273–281`)
   - Gate 3: symbol+side not blocked (ceiling8-type blocks bypassed for Score ≥ 9) (`auto_open.mjs:283–310`)
   - Gate 4: no duplicate position (same symbol + side) (`auto_open.mjs:312–315`)
   - Gate 5: heatmap SHORT entries only — structural R/R ≥ 2.0 (`auto_open.mjs:317–326`)
   - Gate 6: 6-hour SL cooldown — no re-entry within 6h of a stop_loss_hit on same symbol+side (`auto_open.mjs:328–357`)
10. **paper_broker** — order written to `trading/execution/orders/`.

### What blocks an entry

| Block | Source | Duration |
|-------|--------|---------|
| Regime RED (ATR < 1.5% or FNG < 5) | regime_filter.py | Until next scan passes |
| Score < 9 | smc_detector/smc_scan | Until setup upgrades |
| Bidirectional conflict (8 vs. 8) | smc_scan.mjs | Until one side drops |
| FNG ≤ 25 (LONG only) | smc_scan.mjs | Until FNG > 25 |
| thesis_reviewer rejection | Claude Haiku | Until next scan re-evaluates |
| Max 5 positions | auto_open.mjs Gate 1 | Until a position closes |
| Cash floor 20% NAV | auto_open.mjs Gate 2 | Until cash recovers |
| Symbol block (ceiling8 or stop_loss) | portfolio_state.json | Until blocked_until date |
| SL cooldown | auto_open.mjs Gate 6 | 6 hours |

---

## 5. Exit Rules

### Stop-Loss

Computed at open:
```
SL_level_LONG  = entry_price × (1 − sl_pct / 100)
SL_level_SHORT = entry_price × (1 + sl_pct / 100)
```

| Score | SL % | File:line |
|-------|------|-----------|
| 10 | 2.0% | `auto_open.mjs:65` |
| 9  | 1.5% | `auto_open.mjs:66` |
| 8  | 3.3% | `auto_open.mjs:67` |

SL is enforced by `thesis_expiry_check.mjs` checking mark price vs. `sl_level_usd`. When `|pnl_pct| ≥ 5%`, position is left to the SL engine (not auto-closed by expiry triggers). (`thesis_expiry_check.mjs:52`)

### Take-Profit

Two partial TPs (50% each):
- **TP1** (early de-risk): `early_tp_pct` from SCORE_PARAMS, or first structural supply/demand zone above/below entry (`structural_tp.py`).
- **TP2** (full close): `take_profit_pct` from SCORE_PARAMS, or second structural zone.

| Score | TP1 % | TP2 % |
|-------|-------|-------|
| 10 | 8% | 20% |
| 9  | 3% | 8%  |
| 8  | 7% | 18% |

Structural TP source takes precedence when available. (`auto_open.mjs:39–57`, `structural_tp.py`)

Heatmap LONG entries: **no fixed TP** — trailing stop manages exit. Note: heatmap_trader is currently DISABLED.

### Trailing Stop

- Triggered after price moves `breakeven_trigger_pct` in profit.
- Trail distance: `trailing_stop_distance_pct`.
- Score 9: trigger +3%, trail 2%. Score 10: trigger +8%, trail 5%. (`auto_open.mjs:65–66`)

### Thesis-window auto-close (time-based)

`thesis_expiry_check.mjs` runs at every scan. Four triggers:

| Trigger | Condition | Close reason |
|---------|-----------|-------------|
| Thesis expiry | `thesis_valid_until` exceeded AND `|pnl_pct| < 3%` | `thesis_expired_stagnant` |
| Stagnation (generic) | open > 10 days AND `|pnl_pct| < 2%` | `thesis_expired_stagnant` |
| Stagnation (crypto) | open > 7 days AND `|pnl_pct| < 1.5%` | `thesis_expired_stagnant` |
| RSI exhaustion SHORT | RSI_daily < 40 AND pnl > 0 AND days ≥ 2 | `rsi_exhaustion_short` |
| RSI exhaustion LONG | RSI_daily > 70 AND pnl > 0 AND days ≥ 2 | `rsi_exhaustion_long` |
| Direction-flip | opposing signal score ceiling ≥ 7 | `direction_flip` |

Positions with `|pnl_pct| ≥ 5%` are excluded from time-based closes. (`thesis_expiry_check.mjs:52`)

### Thesis windows by signal type

| Signal type | Window | File:line |
|------------|--------|-----------|
| sweep_reversal_4h | 2 days | `auto_open.mjs:247` |
| sweep_reversal_4h_short | 10 days | `auto_open.mjs:247` |
| sweep_reversal_1h | 2 days | `auto_open.mjs:247` |
| sweep_reversal_1h_short | 3 days | `auto_open.mjs:247` |
| smc_detector (Score 9) | 7 days | `auto_open.mjs:247` |
| level_entry | 10 days | `auto_open.mjs:247` |
| other catalyst (Score 9) | 14 days | `auto_open.mjs:247` |
| Score 8 non-heatmap | 14 days | `auto_open.mjs:248` |
| Score 10 | none (no expiry) | `auto_open.mjs:246` |

---

## 6. Position Sizing and Risk

### Position sizing formula

```
margin_EUR     = NAV × notional_pct
notional_EUR   = margin_EUR × leverage
```

| Score | notional_pct | leverage | sl_pct | margin per trade |
|-------|-------------|----------|--------|-----------------|
| 10 | 5% NAV | 20× | 2.0% | 5% NAV |
| 9  | 5% NAV | 20× | 1.5% | 5% NAV |
| 8  | 5% NAV | 12× | 3.3% | 5% NAV |

(`auto_open.mjs:64–70`)

**Risk per trade in R:** With Score 9, margin = 5% NAV, leverage = 20×, SL = 1.5%. Market exposure = 100% NAV. Max loss = 100% NAV × 1.5% = **1.5% NAV per trade**. At 875 EUR NAV: ~13 EUR maximum loss per trade. In R terms: 1R = this 1.5% NAV amount.

**EUR/USD conversion:** fixed rate `1.08` (placeholder, no live FX feed). (`portfolio_state.mjs:44`)  
NOT VERIFIED: This rate was set at system creation and is not updated.

### Leverage table (from execution rules, applied via SCORE_PARAMS)

| SL distance | Max leverage | Applied to |
|------------|-------------|-----------|
| ≤ 2% | 20× | Score 9 (SL=1.5%), Score 10 (SL=2.0%) |
| ≤ 4% | 12× | Score 8 (SL=3.3%) |
| ≤ 7% | 7× | Score 7 |

(Full table in `rules/execution.md`. SCORE_PARAMS in `auto_open.mjs:64–70` is the authoritative code.)

### Portfolio limits

| Limit | Value | Enforced in |
|-------|-------|------------|
| Max open swing positions | 5 | `auto_open.mjs` Gate 1 |
| Cash floor | 20% NAV | `auto_open.mjs` Gate 2 |
| Duplicate position | 1 per symbol+side | `auto_open.mjs` Gate 4 |
| OB-scalp parallel slots | max 2 | `scalp_open.mjs` (separate limit) |

No daily/weekly loss limit is enforced in code. The 20% cash floor is the only portfolio-level guard.

**Kill switch:** none implemented. Manual intervention required.

### Ceiling8 block

After a `direction_flip_ceiling8` or `policy_violation_score8` close: 14-day block on that symbol+side.  
Score ≥ 9 auto-bypasses this block. (`auto_open.mjs:290–310`)

### SL cooldown

After a `stop_loss_hit`: 6-hour block on same symbol+side re-entry. (`auto_open.mjs:328–357`)

---

## 7. Execution

### Order types (all paper/virtual)

All orders are "market fills" at the last cached price. No limit orders in the execution layer.  
`level_entry.py` computes a Fib 882 limit level conceptually, but `auto_open.mjs` fills at the current market price — **not** the 882 level. This is a known gap between the signal and the fill.

### Price lookup priority (crypto)

1. `positioning_data.json` → `mark_price_usd` (most recent live mark price)
2. `indicator_cache.json` → `mark_price_usd`
3. `ohlcv_daily_<SYM>.json` → last candle close

(`auto_open.mjs:143–173`)

### Fill model

Immediate fill at lookup price. No slippage modeled in portfolio accounting.  
`level_entry.py` applies 0.05% slippage for its internal G12 R/R gate only — this does not affect the actual simulated fill price.

### Fees

`level_entry.py:71`: `FEE_PCT = 0.05%` per side, used only for G12 net R/R calculation.  
Portfolio accounting does not deduct fees — `cumulative_fees_eur` is always 0.  
NOT VERIFIED: Whether 0.05% matches current Bitunix maker fee.

### Restart behavior

Pending SMC setups (Score 8, IDM not yet swept) persist in `trading/cache/smc_pending_setups.json`. On restart they are reloaded — detection continues from where it left off.

If `portfolio_state.json` is missing: `loadOrInit()` creates a fresh 1000 EUR portfolio, silently losing all position history.

---

## 8. AI and Manual Steps

### AI model: Claude Haiku (thesis_reviewer)

- **Model:** Claude Haiku (via Anthropic SDK, `thesis_reviewer.mjs:14`)
- **When called:** for every SMC Score ≥ 9 and every level_entry Score 9, before auto_open
- **Input:** symbol, score, side, entry_price, H1 level, IDM level, origin, OTE zone, nearest buy/sell walls (USD notional), funding rate, L/S ratio
- **Output:** `{"approved": bool, "confidence": 1–10, "reason": "≤ 15 words"}`
- **Rejection criteria** (from system prompt `thesis_reviewer.mjs:103–135`):
  - SHORT: buy wall > $3M within 1% of entry AND TP cannot clear it → REJECT
  - LONG: sell wall > $3M within 1% AND TP cannot clear it → REJECT
  - `G7=False` or `RR < 1.5` → REJECT
  - Funding rate > 0.08%/8h against trade direction → REJECT
- **Default bias:** APPROVE unless a structural wall or G7 failure blocks
- **Failure mode:** any API error → `{"approved": false}` → trade blocked
- **Circuit breaker:** auth error → writes `~/.claude/trading/logs/reviewer_auth_block.json`; all subsequent calls skipped until a successful call clears it

### Manual steps

| Step | Trigger | Script |
|------|---------|--------|
| Manual close | Operator decides to exit | `node scripts/execution/manual_close.mjs --symbol X --side Y --reason Z` |
| Manual open | Operator overrides entry | `node scripts/execution/manual_open.mjs --symbol X --side Y --score N --price-usd P` |
| Scan trigger | Operator or cron | `node scripts/paper_runbook.mjs --run-scan` |

The operator can bypass the thesis_reviewer by using `manual_open.mjs` directly.

---

## 9. Workflow and Schedule

### Scan pipeline (each run of `paper_runbook.mjs --run-scan`)

| Step | Script | Fail mode | Purpose |
|------|--------|-----------|---------|
| 0 | paper_runbook health check | warns, proceeds | Cache age, portfolio summary |
| 1 | ohlcv_fetcher.mjs | soft (non-fatal) | Refresh OHLCV all timeframes |
| 2 | positioning_fetcher.mjs | soft | Funding, OI, mark price |
| 3 | liq_heatmap.mjs | soft | Orderbook walls per symbol |
| 3b | level_entry.py | soft (Python) | Fib 882 signals — collect only |
| 4 | regime_filter.py | **hard** (exit 1 → scan aborts) | FNG + ATR gate |
| 5 | smc_detector.py | soft per symbol | SMC scores |
| 5a | bidirectional_conflict_filter | inline JS | Suppress symmetric conflicts |
| 5b | level_conflict_filter | inline JS | Suppress opposite-direction level signals |
| 5c | level_dispatch | inline JS | auto_open level Score 9+ |
| 6 | SMC dispatch | inline JS | thesis_reviewer → auto_open Score 9+ |
| 7 | macro_trader.mjs | **DISABLED** | — |
| 8 | thesis_expiry_check.mjs | soft | Auto-close expiry + stagnation |
| 9 | smc_scalp_detector.py | soft (Python) | 1m pin bar OB scalp (GREEN LONG only) |
| 10 | heatmap_trader.mjs | **DISABLED** | — |

### Timing

- **CronCreate** (session-bound): every 5 minutes during active session
- **No persistent OS scheduler** — scan only runs while the session is open
- **ETIMEDOUT (Python steps):** Windows process killed via `taskkill /F /PID /T` to release file locks (`smc_scan.mjs:70–71`)

### Error handling

| Error type | Behavior |
|-----------|---------|
| ohlcv_fetcher / liq_heatmap / positioning exit non-zero | non-fatal, scan continues without that data |
| regime_filter exit 1 | fatal for scan — no trades, clean exit |
| smc_detector per-symbol exception | symbol skipped, others continue (always exit 0) |
| thesis_reviewer API error | trade blocked (approved: false) |
| auto_open policy gate fail | trade blocked, error logged to stderr |
| portfolio_state.json missing | reinitializes from scratch — position history lost |

---

## 10. Performance Evidence

**All results below are paper trading (virtual, no real money). The system has never been run live.**

### Paper Trading Results

**Period:** 2026-06-08 to 2026-11-27 (~5.5 months)  
**Source:** `trading/execution/portfolio/trade_ledger.jsonl` + `portfolio_analytics.mjs`  
**Caution:** This population mixes multiple strategy versions, manual entries, and sizing corrections. It is not a clean single-strategy sample.

| Metric | Value |
|--------|-------|
| Total closed trades | 54 |
| Wins | 21 |
| Losses | 33 |
| Win rate | 38.9% |
| Average win | +6.13 EUR |
| Average loss | −7.74 EUR |
| Expectancy | −2.35 EUR / trade |
| Profit factor | 80.87 / 241.04 = **0.34** (< 1.0) |
| Total realized PnL | −126.81 EUR |
| NAV (started 1000 EUR) | ~875.74 EUR (−12.4%) |
| Average hold time | 29.3 days |

**Break-even win rate:**  
`BE_WR = 7.74 / (6.13 + 7.74) = 55.8%` — current 38.9% is well below break-even.

**By close reason:**

| Reason | Count | Total EUR | Avg EUR |
|--------|-------|-----------|---------|
| stop_loss_hit | 29 | −241.04 | −8.31 |
| take_profit_hit | 14 | +80.87 | +5.78 |
| other_manual / direction_flip | 8 | +25.74 | +3.22 |
| thesis_expired_stagnant | 3 | +7.62 | +2.54 |

SL hits = 53.7% of trades; account for 94.4% of total losses. This is the dominant loss driver.

**By side:**

| Side | Trades | WR | Expectancy EUR |
|------|--------|----|----------------|
| LONG | 49 | 38.8% | −2.24 |
| SHORT | 5 | 40.0% | −3.45 |

**Fees included:** NO. Fees are not deducted in portfolio accounting. Actual results would be worse.

**Manual interventions:** several entries in the ledger are `manual: true` or contain resize/correction reasons. Exact count not separately tracked.

**Strategies / versions tested:** NOT VERIFIED — multiple backtest scripts exist suggesting iterative optimization (`backtest_grid.py`, `backtest_scalp_grid.py`, `backtest_rr_grid.py`), but number of configurations tested is unrecorded.

**Out-of-sample validation:** NOT VERIFIED.

**Market phases covered:** mixed — rising, falling, and sideways phases over ~5.5 months including varying FNG readings (8 to 70+).

**Buy-and-hold comparison:** NOT VERIFIED — no systematic comparison to BTC/ETH buy-and-hold over the same period was computed.

**Statistical significance:** With 54 closed trades, results are **not statistically significant**. The 95% confidence interval for 38.9% WR is approximately [26%, 53%] (binomial). The strategy cannot be called profitable or unprofitable with confidence at this sample size. A minimum of ~100 trades (preferably 300+) under consistent parameters is needed for meaningful inference.

**What is established:** negative expectancy (−2.35 EUR/trade) over 54 paper trades. Profit factor 0.34. Strategy is not profitable in the observed sample.  
**What is not established:** real-money profitability, robustness across market regimes, or statistical edge.

---

## 11. Known Weaknesses

1. **SL drain is the primary loss driver.** 29/54 SL hits at −8.31 EUR average versus 14 TPs at +5.78 EUR. The SL distance (1.5–3.3%) may be too tight for the crypto ATR at current price levels.

2. **EUR/USD fixed at 1.08.** No live FX feed. If actual EUR/USD diverges, position sizing and PnL accounting are systematically off.

3. **level_entry fill price mismatch.** The Fib 882 signal conceptually requires a limit entry at the 882 level, but `auto_open.mjs` fills at the current market price. R/R calculations inside level_entry.py assume the 882 fill price — actual fill may be significantly worse.

4. **No live fee deduction.** `cumulative_fees_eur` is always 0. Paper performance is overstated.

5. **thesis_reviewer is stateless.** The LLM receives no position history, sector exposure, or portfolio context. It evaluates each signal in isolation.

6. **Sector exposure not tracked in practice.** The `sector` field is rarely populated in auto-generated signals. The documented sector ban (from rules) does not fire.

7. **Windows ETIMEDOUT / taskkill.** A `taskkill /F /PID /T` on Python step timeout can leave `level_entry_state.json` in a partially written state.

8. **No kill switch.** No automated circuit breaker for drawdown. The 20% cash floor is the only portfolio-level guard.

9. **Session-bound scan loop.** The 5-minute CronCreate loop stops silently when the session closes. No alert is sent.

10. **State corruption risk.** If `portfolio_state.json` is unreadable, `loadOrInit()` resets to 1000 EUR with zero positions, losing all accounting state silently.

11. **smc_scalp_detector.py unvalidated.** This path is active but its performance has not been separately measured.

---

## 12. Parameter Table

| Parameter | Value | File:line | Purpose |
|-----------|-------|-----------|---------|
| Initial capital | 1000 EUR | `portfolio_state.mjs:42` | Virtual portfolio starting NAV |
| EUR/USD rate | 1.08 (fixed) | `portfolio_state.mjs:44` | USD→EUR conversion |
| SMC symbols | BTC,ETH,BNB,SOL,XRP,TAO | `smc_detector.py:49` | Symbols scanned |
| EMA period (daily) | 200 | `smc_detector.py:51` | G2 gate on daily BOS path |
| EMA period (sweep 4H/1H) | 50 | `smc_detector.py:61,81` | G2 gate on sweep path |
| Pivot fractal len (daily) | 2 → 5-bar | `smc_detector.py:52` | Swing high/low detection |
| Pivot fractal len (4H sweep) | 5 → 11-bar | `smc_detector.py:58` | 4H swing identification |
| ATR period | 14 | `regime_filter.py:45` | Regime volatility gate |
| ATR min % | 1.5% | `regime_filter.py:47` | Minimum volatility threshold |
| FNG hard low | 5 | `regime_filter.py:42` | Absolute panic → RED |
| FNG soft low | 5 | `regime_filter.py:43` | (same as hard low currently) |
| FNG high | 80 | `regime_filter.py:44` | Extreme greed → LONG_ONLY |
| FNG LONG min (smc dispatch) | 25 | `smc_scan.mjs:412` | LONG suppressed if FNG ≤ 25 |
| Pin-bar threshold (LONG) | 0.70 | `smc_detector.py:67` | G1 sweep candle rejection |
| Pin-bar threshold (SHORT) | 0.70 | `smc_detector.py:73` | G1 sweep candle rejection |
| OTE low Fib | 0.618 | `smc_detector.py:53` | OTE zone lower bound |
| OTE high Fib | 0.786 | `smc_detector.py:54` | OTE zone upper bound |
| Fib 882 (level_entry) | 0.882 | `level_entry.py:56` | Entry level Fibonacci |
| Sweep max history (4H) | 80 bars | `smc_detector.py:60` | How far back to search (~13d) |
| Sweep max bars ago | 12 bars | `smc_detector.py:60` | Max age of sweep candle (~2d) |
| Score 9 SL | 1.5% | `auto_open.mjs:66` | Stop-loss distance |
| Score 9 leverage | 20× | `auto_open.mjs:66` | Leverage multiplier |
| Score 9 notional_pct | 5% NAV | `auto_open.mjs:66` | Margin as % of NAV |
| Score 9 TP1 | 3% | `auto_open.mjs:66` | First partial TP (50% position) |
| Score 9 TP2 | 8% | `auto_open.mjs:66` | Second partial TP (remaining 50%) |
| Score 10 SL | 2.0% | `auto_open.mjs:65` | Stop-loss distance |
| Score 10 TP2 | 20% | `auto_open.mjs:65` | Fixed TP (structural overrides) |
| Score 8 SL | 3.3% | `auto_open.mjs:67` | Stop-loss (monitoring only, no auto_open) |
| Max swing positions | 5 | `auto_open.mjs:267` | Portfolio limit |
| Cash floor | 20% NAV | `auto_open.mjs:274` | Minimum cash reserve |
| SL cooldown | 6 hours | `auto_open.mjs:330` | Re-entry cooldown after SL |
| Stagnation days (crypto) | 7 | `thesis_expiry_check.mjs:46` | Auto-close if stagnant |
| Stagnation % (crypto) | 1.5% | `thesis_expiry_check.mjs:47` | Auto-close pnl_pct threshold |
| Stagnation days (generic) | 10 | `thesis_expiry_check.mjs:44` | Generic stagnation threshold |
| Stagnation % (generic) | 2% | `thesis_expiry_check.mjs:45` | Generic pnl_pct threshold |
| RSI SHORT exhaustion | < 40 daily | `thesis_expiry_check.mjs:48` | Take profit when momentum gone |
| RSI LONG exhaustion | > 70 daily | `thesis_expiry_check.mjs:49` | Take profit when momentum gone |
| Level_entry fee pct | 0.05% | `level_entry.py:71` | Net R/R gate calculation (G12) |
| Level_entry slippage pct | 0.05% | `level_entry.py:72` | Net R/R gate calculation (G12) |
| Level_entry min net RRR | 2.0 | `level_entry.py:69` | G12 gate |
| Level_entry Score 9 threshold | $5M notional | `level_entry.py:62` | Liq cluster size for Score 9 |
| Max level positions | 2 | `level_entry.py:60` | Separate slot limit |
| Ceiling8 bypass score | ≥ 9 | `auto_open.mjs:297` | Score 9 overrides ceiling8 blocks |
| Bidirectional bypass | Score 9 wins vs 8 | `smc_scan.mjs:200–210` | Asymmetric conflict resolution |
| thesis_reviewer model | Claude Haiku | `thesis_reviewer.mjs:14` | LLM gate model |
| Max price data age | 2h | `risk_engine.mjs:17` | Data freshness gate |

---

## 13. Porting Package

### Required data endpoints

| Data | Endpoint / source | Symbols | Timeframes | History |
|------|------------------|---------|------------|---------|
| OHLCV | Bitunix REST (`/api/v1/spot/candles` or futures endpoint) | BTC,ETH,BNB,SOL,XRP,TAO | daily, 4H, 1H, 15m | 200d; 100×4H; 30×1H; 10×15m |
| Orderbook snapshot | Bitunix orderbook depth | BTC,ETH,XRP,SOL,BNB | — | 20 price levels each side |
| Funding rate | Bitunix funding endpoint | BTC,ETH,BNB,SOL,XRP | — | Current only |
| L/S ratio | Bitunix | BTC,ETH,BNB,SOL,XRP | — | Current only |
| FNG | `https://api.alternative.me/fng/?limit=1&format=json` | — | — | Current only |

### Core decision logic (pure function pseudocode)

```python
def evaluate_symbol(symbol, candles_daily, candles_4h, candles_1h,
                    fng_value, liq_walls, funding_rate) -> dict:
    """
    Returns: {"action": "open"|"monitor"|"skip",
              "side": "long"|"short", "score": int,
              "sl_pct": float, "tp1_pct": float, "tp2_pct": float,
              "leverage": int, "margin_pct_nav": float, "reason": str}
    """
    # 1. Regime gate
    atr14 = calc_atr_wilder(candles_daily[-15:], period=14)
    if atr14 / candles_daily[-1]['close'] < 0.015:
        return {"action": "skip", "reason": "atr_too_low"}
    if fng_value < 5:
        return {"action": "skip", "reason": "fng_panic"}
    direction_filter = "LONG_ONLY" if fng_value > 80 else "BOTH"

    # 2. Daily BOS + IDM path
    pivot_highs, pivot_lows = find_pivots(candles_daily, pivot_len=2)
    bos = find_last_bos(candles_daily, pivot_highs, pivot_lows)
    score, side = 0, None
    if bos:
        idm = find_idm_and_origin(candles_daily, bos, pivot_highs, pivot_lows)
        idm_swept, origin_intact = check_idm_sweep(candles_daily, bos, idm)
        if idm_swept and origin_intact:
            ema200 = calc_ema([c['close'] for c in candles_daily], 200)
            g2 = price_on_correct_side_of_ema200(bos['direction'], candles_daily[-1]['close'], ema200)
            score = 9 if g2 else 8
            side = bos['direction']
        elif not idm_swept:
            # Pending: check intraday 4H sweep
            idm_swept_4h, _ = check_idm_sweep_4h(candles_4h, bos_timestamp=bos_ts, ...)
            if idm_swept_4h and origin_intact:
                score = 9; side = bos['direction']

    # 3. Sweep-reversal 4H path (independent)
    # G1=pin_bar≥0.70, G2=price>EMA50_4h, G3=sweep_confirmed,
    # G4=OB_identified, G5=in_OB, G6=sweep_candle_bullish, G7=rr≥3.0
    # Score = sum of gates; if G2=False → cap at 8
    sr = detect_sweep_reversal_4h(candles_4h, pivot_lows, ema200, symbol)
    if sr and sr['score'] > score:
        score, side = sr['score'], sr['side']

    # 4. Score routing
    if score >= 9:
        if direction_filter == "LONG_ONLY" and side == "short":
            return {"action": "skip", "reason": "direction_filter"}
        if fng_value <= 25 and side == "long":
            return {"action": "skip", "reason": "fng_long_min"}
        # LLM gate
        if not thesis_reviewer_approved(symbol, score, side, liq_walls, funding_rate):
            return {"action": "skip", "reason": "thesis_reviewer_rejected"}
        return {"action": "open", "score": score, "sl_pct": 1.5,
                "tp1_pct": 3.0, "tp2_pct": 8.0, "leverage": 20, "margin_pct_nav": 0.05}
    elif score == 8:
        return {"action": "monitor", "score": 8}
    return {"action": "skip"}
```

### Libraries and versions

| Library | Used in | Note |
|---------|---------|------|
| Node.js | all .mjs scripts | NOT VERIFIED exact version |
| Python 3.13 | all .py scripts | Inferred from ETIMEDOUT handler code |
| @anthropic-ai/sdk | thesis_reviewer.mjs | NOT VERIFIED exact version |
| `child_process`, `fs`, `path` | Node built-ins | — |
| `json`, `os`, `urllib`, `pathlib` | Python built-ins | — |
| numpy / pandas | NOT USED | All calculations in pure Python loops |

### State persisted between runs

| File | Content | Reset risk |
|------|---------|-----------|
| `trading/cache/smc_pending_setups.json` | Score-8 setups awaiting IDM sweep | Delete → setups re-detected next scan |
| `trading/cache/level_entry_state.json` | Armed/triggered level setups | Delete → levels re-arm from scratch |
| `trading/execution/portfolio/portfolio_state.json` | Positions, cash, NAV, blocks | Delete → **silent 1000 EUR reset, positions lost** |
| `trading/execution/portfolio/trade_ledger.jsonl` | Append-only trade events | Delete → analytics history lost |
| `trading/cache/liq_heatmap.json` | Orderbook walls (expires ~20min) | Stale → thesis_reviewer uses old walls |
| `trading/cache/positioning_data.json` | Funding, L/S ratio (expires ~100min) | Stale → thesis_reviewer uses old data |

### Fee and minimum assumptions

- Maker fee: 0.05% per side — used in level_entry G12 only. NOT VERIFIED against actual Bitunix fee.
- Slippage: 0.05% per side — level_entry G12 only. NOT modeled in portfolio accounting.
- Minimum capital: ~200 EUR (to satisfy 20% cash floor when 5% NAV margin per trade is deducted)
- Minimum order size: NOT VERIFIED (paper system, no actual minimum enforced)

### Ten recorded decisions as test cases

**Five entries (opened):**

| # | Symbol | Side | Score | Signal reason | Entry (EUR) | SL % |
|---|--------|------|-------|--------------|-------------|------|
| E1 | SOL | long | 9 | `sweep_reversal_1h: 1H sweep of 4H pivot 71.0200 → long G1=T G2=T G4=T G6=T G7=T RR=14.4` | ~65.40 | 2.5% |
| E2 | XRP | long | 9 | `sweep_reversal_1h: 1H sweep of 4H pivot 0.9472 → long G1=T G2=T G4=T G6=T G7=T RR=250.9` | ~0.86 | 2.5% |
| E3 | BTC | long | 9 | `sweep_reversal_1h: 1H sweep of 4H pivot 60356.2 → long G1=T G2=F G4=T G6=T G7=T RR=221.1` | — | — |
| E4 | BNB | long | 9 | `sweep_reversal_1h: 1H sweep of 4H pivot 543.43 → long G1=T G2=F G4=T G6=T G7=T RR=5.3` | — | — |
| E5 | SOL | short | 9 | `sweep_reversal_1h_short: 1H sweep of 4H pivot 71.38 → short G1=T G2=F G4=T G6=T G7=T RR=7.9` | — | — |

Exact candle snapshots at signal time are not stored — only derived parameters are logged in `trade_ledger.jsonl`.

**Five rejections (blocked):**

| # | Symbol | Side | Score | Block source | Reason |
|---|--------|------|-------|-------------|--------|
| R1 | ETH | short | 9 | thesis_reviewer | "Massive buy wall at entry blocks SHORT downside immediately" ($1628k sell wall at +0.5%) |
| R2 | ETH | short | 9 | thesis_reviewer | "Massive $24.6M buy wall at entry blocks downside momentum" |
| R3 | ETH | long | 8 | bidirectional_conflict_filter | Score 8 suppressed — Score 9 SHORT wins conflict |
| R4 | SOL | long | 8 | bidirectional_conflict_filter | LONG+SHORT 8/8 symmetric — Konsolidierung |
| R5 | TAO | short | 8 | bidirectional_conflict_filter | LONG+SHORT 8/8 symmetric — Konsolidierung |

R1–R5 occurred on 2026-12-17 (this session). Visible in stderr scan output.

### Verification checklist

- [ ] EMA(200) on 200+ daily closes matches within 0.01% of reference value
- [ ] ATR(14, Wilder) on 50 daily bars matches within 0.01%
- [ ] 5-bar fractal finds same pivot highs/lows on a known OHLCV sequence
- [ ] BOS detected when and only when candle CLOSE crosses last pivot (not wick)
- [ ] IDM identified as most recent opposite pivot between H1 and BOS
- [ ] IDM sweep fires when any wick (not close) crosses IDM level in the window
- [ ] OTE zone: `origin + 0.618 × (H1 − origin)` to `origin + 0.786 × (H1 − origin)`
- [ ] Pin-bar score: `(close − low) / (high − low) ≥ 0.70` for LONG sweep
- [ ] Score 9 vs Score 8 bidirectional: Score 9 passes, Score 8 blocked
- [ ] FNG ≤ 25: LONG Score 9 blocked, SHORT Score 9 passes
- [ ] Gate 1–6 in auto_open block correctly (test with mocked portfolio_state)
- [ ] thesis_reviewer API failure → `approved: false` → trade blocked (not opened)
- [ ] SL cooldown: re-entry blocked within 6h of same symbol+side SL hit
- [ ] Crypto stagnation: position open > 7 days AND |pnl_pct| < 1.5% → auto-close

---

## 14. Glossary

| Term | Definition |
|------|-----------|
| ATR | Average True Range — volatility measure |
| BOS | Break of Structure — candle body closes beyond most recent swing extreme |
| CHoCH | Change of Character — first counter-trend BOS (not an entry trigger in this system) |
| EMA | Exponential Moving Average |
| FNG | Fear & Greed Index (alternative.me, 0–100) |
| FVG | Fair Value Gap — 3-candle gap; referenced in SMC theory but not a scored gate here |
| G1–G7 | Gate 1 through Gate 7 — scoring criteria (see Section 3) |
| H1 | The pivot level broken by the BOS — sets the structural anchor |
| IDM | Inducement — the pivot level swept to trigger stop-losses before the real move |
| LSOB | Liquidity Sweep + Order Block |
| MSS | Market Structure Shift — second BOS confirming trend change (not a separate gate) |
| NAV | Net Asset Value — current portfolio equity |
| OB | Order Block — last candle of opposing color before an impulse move |
| OTE | Optimal Trade Entry — 61.8%–78.6% Fibonacci retracement zone |
| R/R | Risk-to-Reward ratio |
| sweep_reversal | Signal path: wick below daily pivot low + bullish close (pin bar) |
| ceiling8 | 14-day re-entry block after direction_flip on a Score-8-or-lower signal |
| thesis_reviewer | LLM (Claude Haiku) gate validating orderbook context before auto_open |
| thesis_valid_until | Expiry date of a signal thesis |
| paper_runbook | Master orchestration script for a single scan run |
| ob_scalp | Short-duration 1m pin-bar scalp strategy (separate position slot limit) |
| direction_filter | LONG_ONLY / SHORT_ONLY / BOTH — set by regime_filter based on FNG |
| EXECUTION_MODE | Always `virtual` — no live orders |

---