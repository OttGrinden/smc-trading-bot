#!/usr/bin/env python3
"""
regime_filter.py — Crypto market regime gate (Step 0 in scan.mjs)

Two independent gates:
  1. ATR(14) / current_price >= ATR_MIN_PCT (1.5%)
     — hard block: market too quiet to trade meaningfully → RED
  2. Fear & Greed Index
     — FNG < FNG_HARD_LOW (5)   → RED (absolute panic, hard block)
     — FNG < FNG_SOFT_LOW (10)  → GREEN + direction_filter=SHORT_ONLY (extreme fear)
     — FNG > FNG_HIGH (80)      → GREEN + direction_filter=LONG_ONLY  (extreme greed)
     — FNG 10–80                → GREEN + direction_filter=BOTH

Exit 0 = GREEN  → scan continues; direction_filter tells smc_detector which sides are allowed
Exit 1 = RED    → scan aborts cleanly, no trades opened (ATR too low or absolute panic)

stdout: single JSON line with full regime details (read by scan.mjs)
stderr: diagnostic messages

OHLCV source : trading/cache/ohlcv_daily_BTC.json
               format: [{timestamp, open, high, low, close, volume}, ...]  oldest-first
F&G API      : https://api.alternative.me/fng/?limit=1&format=json
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
import urllib.error
from typing import Optional

import pathlib as _pathlib
_BASE = _pathlib.Path(__file__).resolve().parent.parent
OHLCV_PATH = str(_BASE / 'trading' / 'cache' / 'ohlcv_daily_BTC.json')

# ── File paths ─────────────────────────────────────────────────────────────────
FNG_URL    = 'https://api.alternative.me/fng/?limit=1&format=json'

# ── Thresholds ─────────────────────────────────────────────────────────────────
FNG_HARD_LOW  = 5    # below → absolute panic → RED (hard block)
FNG_SOFT_LOW  = 5    # below (but ≥ HARD_LOW) → extreme fear → GREEN + SHORT_ONLY
FNG_HIGH      = 80   # above → extreme greed → GREEN + LONG_ONLY
ATR_PERIOD  = 14
ATR_MIN_PCT = 0.015  # 1.5% of current price
ATR_WINDOW  = 50     # how many candles to feed into ATR calc (≥ ATR_PERIOD + 1)
FNG_TIMEOUT = 8      # seconds

# ── ATR (Wilder's smoothing, pure Python — no pandas/numpy) ───────────────────

def calc_atr(candles: list, period: int = ATR_PERIOD) -> float:
    """
    Wilder's Average True Range from a list of OHLCV dicts (oldest-first).

    True Range = max(H-L, |H-prev_C|, |L-prev_C|)
    Seed       = simple mean of first `period` TR values
    Smoothing  = (prev_ATR * (period-1) + TR) / period
    """
    if len(candles) < period + 1:
        raise ValueError(
            f'calc_atr needs at least {period + 1} candles, got {len(candles)}'
        )

    # Build True Range series (skips candle[0] — no previous close)
    tr_series: list[float] = []
    for i in range(1, len(candles)):
        high  = float(candles[i]['high'])
        low   = float(candles[i]['low'])
        prev_c = float(candles[i - 1]['close'])
        tr = max(high - low, abs(high - prev_c), abs(low - prev_c))
        tr_series.append(tr)

    # Seed: plain average of first `period` TR values
    atr = sum(tr_series[:period]) / period

    # Wilder's smoothing for all remaining TR values
    for tr in tr_series[period:]:
        atr = (atr * (period - 1) + tr) / period

    return atr


# ── Fear & Greed Index fetch ───────────────────────────────────────────────────

def fetch_fng() -> Optional[dict]:
    """
    Fetch latest Fear & Greed value from alternative.me.
    Returns {'value': int, 'classification': str} or None on any failure.
    If None: caller treats F&G check as skipped (does not block GREEN).
    """
    try:
        req = urllib.request.Request(
            FNG_URL,
            headers={'User-Agent': 'Mozilla/5.0 regime_filter/1.0'},
        )
        with urllib.request.urlopen(req, timeout=FNG_TIMEOUT) as resp:
            raw = json.loads(resp.read().decode('utf-8'))

        entry = raw['data'][0]
        value = int(entry['value'])
        classification = str(entry.get('value_classification', ''))
        return {'value': value, 'classification': classification}

    except Exception as exc:
        _err(f'fng_fetch_failed: {exc}')
        return None


# ── Helpers ────────────────────────────────────────────────────────────────────

def _err(msg: str) -> None:
    print(json.dumps({'warning': msg}), file=sys.stderr)


def _abort(result: dict) -> None:
    """Print result JSON and exit RED (1)."""
    result['regime'] = 'RED'
    print(json.dumps(result))
    sys.exit(1)


# ── Main ───────────────────────────────────────────────────────────────────────

def main() -> None:
    result: dict = {
        'regime':             'UNKNOWN',
        'direction_filter':   'BOTH',
        'btc_price':          None,
        'atr_14':             None,
        'atr_pct':            None,
        'atr_ok':             None,
        'fng_value':          None,
        'fng_classification': None,
        'fng_ok':             None,
        'reason':             None,
    }

    # ── 1. Load BTC OHLCV ──────────────────────────────────────────────────
    if not os.path.exists(OHLCV_PATH):
        result['reason'] = 'ohlcv_file_missing'
        _err(f'OHLCV file not found: {OHLCV_PATH}')
        _abort(result)

    with open(OHLCV_PATH, encoding='utf-8') as fh:
        candles = json.load(fh)

    if not isinstance(candles, list) or len(candles) < ATR_PERIOD + 1:
        result.update({'reason': 'ohlcv_insufficient_data', 'candle_count': len(candles)})
        _err(f'Need ≥{ATR_PERIOD + 1} candles, got {len(candles)}')
        _abort(result)

    latest         = candles[-1]
    btc_price      = float(latest['close'])
    result['btc_price'] = round(btc_price, 2)

    # ── 2. ATR(14) volatility check ────────────────────────────────────────
    window = candles[-ATR_WINDOW:]   # last 50 candles → stable ATR estimate
    try:
        atr     = calc_atr(window, period=ATR_PERIOD)
        atr_pct = atr / btc_price
    except Exception as exc:
        result['reason'] = f'atr_calc_error: {exc}'
        _err(str(exc))
        _abort(result)

    result['atr_14']  = round(atr, 2)
    result['atr_pct'] = round(atr_pct * 100, 3)
    result['atr_ok']  = atr_pct >= ATR_MIN_PCT

    if not result['atr_ok']:
        result['reason'] = (
            f'atr_too_low: {result["atr_pct"]}% < {ATR_MIN_PCT * 100}%'
        )
        _abort(result)

    # ── 3. Fear & Greed check ──────────────────────────────────────────────
    fng = fetch_fng()

    if fng is None:
        # API unreachable → log warning, do NOT block trading on missing data
        result['fng_ok'] = None
        _err('fng_api_unavailable: skipping F&G gate, continuing as GREEN')
    else:
        v = fng['value']
        result['fng_value']          = v
        result['fng_classification'] = fng['classification']

        if v < FNG_HARD_LOW:
            # Absolute panic — hard block
            result['fng_ok'] = False
            result['reason'] = f'fng_absolute_panic: {v} < {FNG_HARD_LOW}'
            _abort(result)
        elif v < FNG_SOFT_LOW:
            # Extreme fear zone (FNG_HARD_LOW ≤ v < FNG_SOFT_LOW) — allow SHORT only
            # With SOFT_LOW=HARD_LOW=5 this branch is never reached; both directions allowed from FNG=5
            result['fng_ok']           = True
            result['direction_filter'] = 'SHORT_ONLY'
            result['reason']           = f'fng_extreme_fear: {v} < {FNG_SOFT_LOW} → SHORT_ONLY'
        elif v > FNG_HIGH:
            # Extreme greed — allow LONG only
            result['fng_ok']           = True
            result['direction_filter'] = 'LONG_ONLY'
            result['reason']           = f'fng_extreme_greed: {v} > {FNG_HIGH} → LONG_ONLY'
        else:
            result['fng_ok'] = True
            # direction_filter stays 'BOTH'

    # ── GREEN ──────────────────────────────────────────────────────────────
    if result['reason'] is None:
        result['reason'] = 'all_conditions_met'
    result['regime'] = 'GREEN'
    print(json.dumps(result))
    sys.exit(0)


if __name__ == '__main__':
    main()
