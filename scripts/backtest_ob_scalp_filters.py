#!/usr/bin/env python3
"""
backtest_ob_scalp_filters.py — Filter-Validierung für OB-Scalp-Strategie.

Testet ob Heatmap/Positioning-Filter (die Live-Implementierung verwendet) die
Strategie-Performance verbessern. Nutzt historische Daten die tatsächlich
verfügbar sind:

  1. Funding-Rate-Filter (exakt wie live):
     - Binance Futures /fapi/v1/fundingRate — historisch verfügbar seit 2020
     - Threshold: funding_rate >= -0.0005 (-0.05%/8h)

  2. Volume-Proxy für BS-Ratio (Heatmap-Approximation):
     - Binance 1m-Klines enthalten taker_buy_volume (field 9)
     - taker_buy_pct = taker_buy_vol / total_vol
     - Threshold: taker_buy_pct >= 0.50 (Käufer-Dominanz zum Entry-Zeitpunkt)

  3. Kombination beider Filter

Vergleich: ohne Filter vs. einzelne Filter vs. kombiniert.
Symbole: BTC, ETH, SOL, BNB, XRP | 2 Jahre | TP=0.15% 2h pin0.5
"""
import importlib.util, pathlib, sys, json, bisect, time, urllib.request
from datetime import datetime, timezone

sys.argv = ['x']
_HERE = pathlib.Path(__file__).resolve().parent

# ── Imports aus backtest_smc.py ───────────────────────────────────────────────
spec = importlib.util.spec_from_file_location('bt', _HERE / 'backtest_smc.py')
bt   = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bt)

SYMBOLS  = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP']
YEARS    = 2
B_DAILY  = YEARS * 365
B_4H     = YEARS * 2200
B_1M     = YEARS * 365 * 24 * 60   # 1_051_200

SCALP_TP_PCT   = 0.15
MAX_BARS_1M    = 120   # 2h
PIN_RATIO      = 0.5
SCORE_MIN      = 9

# Filter-Thresholds (identisch zu live smc_scalp_detector.py)
MIN_FUNDING_RATE   = -0.0005   # -0.05%/8h
MIN_TAKER_BUY_PCT  = 0.50      # 50% Käufer-Volumen

BINANCE_FUTURES_FUNDING = 'https://fapi.binance.com/fapi/v1/fundingRate'
BINANCE_KLINES          = 'https://api.binance.com/api/v3/klines'

_funding_cache: dict = {}


def fetch_funding_paginated(symbol: str, total: int = 5000) -> list:
    """Fetch historical funding rates, newest to oldest, paginated."""
    key = f'{symbol}_funding'
    if key in _funding_cache:
        return _funding_cache[key]
    pair    = symbol.upper() + 'USDT'
    all_raw = []
    end_time = None
    per_page = 1000
    while len(all_raw) < total:
        url = f'{BINANCE_FUTURES_FUNDING}?symbol={pair}&limit={per_page}'
        if end_time is not None:
            url += f'&endTime={end_time}'
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                page = json.loads(r.read())
        except Exception as e:
            print(f'  [funding_fetch_error] {symbol}: {e}', file=sys.stderr)
            break
        if not page:
            break
        all_raw = page + all_raw
        end_time = int(page[0]['fundingTime']) - 1
        if len(page) < per_page:
            break
    all_raw.sort(key=lambda x: x['fundingTime'])
    result = [{'ts': int(r['fundingTime']), 'rate': float(r['fundingRate'])} for r in all_raw]
    _funding_cache[key] = result
    return result


def get_funding_at(rates: list, ts_ms: int) -> float | None:
    """Get the most recent funding rate before ts_ms."""
    if not rates:
        return None
    idx = bisect.bisect_right([r['ts'] for r in rates], ts_ms) - 1
    if idx < 0:
        return None
    return rates[idx]['rate']


def fetch_1m_with_volume(symbol: str, total: int) -> list:
    """Fetch 1m bars including taker_buy_pct (field 9 / field 5)."""
    key = f'{symbol}_1m_vol'
    if key in bt._cache:
        return bt._cache[key]
    pair     = symbol.upper() + 'USDT'
    per_page = 1000
    all_raw: list = []
    end_time = None
    while len(all_raw) < total:
        url = f'{BINANCE_KLINES}?symbol={pair}&interval=1m&limit={per_page}'
        if end_time is not None:
            url += f'&endTime={end_time}'
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                page = json.loads(r.read())
        except Exception as e:
            print(f'  [1m_vol_fetch_error] {symbol}: {e}', file=sys.stderr)
            break
        if not page:
            break
        all_raw = page + all_raw
        end_time = int(page[0][0]) - 1
        if len(page) < per_page:
            break
    candles = []
    for row in all_raw:
        vol   = float(row[5]) if float(row[5]) > 0 else 1.0
        tbuy  = float(row[9])
        candles.append({
            'timestamp':      int(row[0]),
            'open':           float(row[1]),
            'high':           float(row[2]),
            'low':            float(row[3]),
            'close':          float(row[4]),
            'volume':         vol,
            'taker_buy_pct':  round(tbuy / vol, 4),
        })
    candles.sort(key=lambda c: c['timestamp'])
    bt._cache[key] = candles
    return candles


def scalp_filtered(symbol, candles_daily, candles_4h, candles_1m, funding_rates,
                   use_funding=False, use_volume=False):
    """
    Scalp-Backtest mit optionalen Filtern.
    use_funding: funding_rate >= MIN_FUNDING_RATE prüfen
    use_volume:  taker_buy_pct >= MIN_TAKER_BUY_PCT prüfen
    """
    bt._mod.SWEEP_G1_PIN_BAR_THRESHOLD = 0.70
    trades = []; pending_ob = {}; last_entry = -99; last_h4_end = -1; ema200 = 50_000.0
    h4ts = [c['timestamp'] for c in candles_4h]
    dts  = [c['timestamp'] for c in candles_daily]

    skipped_funding = 0
    skipped_volume  = 0

    for j in range(bt.WARMUP_1M, len(candles_1m) - 1):
        if j - last_entry < 60:
            continue
        ts  = candles_1m[j]['timestamp']
        h4e = bisect.bisect_right(h4ts, ts)
        de  = bisect.bisect_right(dts, ts)
        if h4e < 20 or de < bt.WARMUP_DAILY:
            continue
        if h4e != last_h4_end:
            last_h4_end = h4e
            h4s  = candles_4h[:h4e]
            ds   = candles_daily[:de]
            _, piv = bt.find_pivots(ds)
            ema200 = bt.calc_ema([c['close'] for c in ds])
            sig = bt.detect_sweep_reversal_4h(h4s, piv, ema200, symbol)
            if sig and sig['score'] >= 8:
                sl, sw = sig['sl_level'], sig['sweep_level']
                pending_ob[symbol] = {
                    'ts': h4s[-1]['timestamp'], 'sl': sl, 'level': sw,
                    'score': sig['score'], 'ob_top': sw * 1.012,
                }
            elif symbol in pending_ob:
                if ts - pending_ob[symbol]['ts'] > 259_200_000:
                    del pending_ob[symbol]
        if symbol not in pending_ob:
            continue
        ob = pending_ob[symbol]
        if ob['score'] < SCORE_MIN:
            continue
        if ts <= ob['ts']:
            continue

        c = candles_1m[j]
        if not (ob['sl'] <= c['close'] <= ob['ob_top']):
            continue
        if c['close'] <= c['open']:
            continue
        body  = c['close'] - c['open']
        lwick = c['open']  - c['low']
        if body <= 0 or lwick < body * PIN_RATIO:
            continue

        # ── Funding-Filter ───────────────────────────────────────────────
        if use_funding:
            fr = get_funding_at(funding_rates, ts)
            if fr is not None and fr < MIN_FUNDING_RATE:
                skipped_funding += 1
                continue

        # ── Volume-Filter (taker_buy_pct) ────────────────────────────────
        if use_volume:
            tbp = c.get('taker_buy_pct')
            if tbp is not None and tbp < MIN_TAKER_BUY_PCT:
                skipped_volume += 1
                continue

        eb = j + 1
        if eb >= len(candles_1m):
            continue
        ep  = candles_1m[eb]['open']
        slp = ob['sl'] * 0.999
        sld = ep - slp
        if sld <= 0 or sld / ep * 100 > SCALP_TP_PCT * 3:
            continue

        tp  = ep * (1 + SCALP_TP_PCT / 100)
        out = bt.simulate_exit(candles_1m, eb, ep, slp, tp, MAX_BARS_1M)
        signal_dt = datetime.fromtimestamp(ts / 1000, tz=timezone.utc)
        trades.append({
            'symbol':        symbol,
            'score':         ob['score'],
            'year':          signal_dt.year,
            'entry_price':   round(ep, 6),
            'sl_dist_pct':   round(sld / ep * 100, 3),
            'taker_buy_pct': round(c.get('taker_buy_pct', 0), 3),
            'funding_rate':  get_funding_at(funding_rates, ts),
            **out,
        })
        del pending_ob[symbol]
        last_entry = eb

    return trades, skipped_funding, skipped_volume


def stats(trades):
    n = len(trades)
    if n == 0:
        return {'n': 0, 'wr': 0.0, 'avg': 0.0, 'be': 0.0, 'above_be': False}
    n_tp   = sum(1 for t in trades if t['result'] == 'tp')
    wr     = round(n_tp / n * 100, 1)
    avg    = round(sum(t['pnl_pct'] for t in trades) / n, 3)
    sl_v   = [t['sl_dist_pct'] for t in trades if 'sl_dist_pct' in t]
    avsl   = sum(sl_v) / len(sl_v) if sl_v else 0
    rr_a   = SCALP_TP_PCT / avsl if avsl > 0 else 0
    be     = round(100 / (1 + rr_a), 1) if rr_a > 0 else 99.0
    return {
        'n': n, 'wr': wr, 'avg': avg, 'be': be, 'above_be': wr > be,
        'n_tp': n_tp,
        'n_sl': sum(1 for t in trades if t['result'] == 'sl'),
        'n_to': sum(1 for t in trades if t['result'] == 'timeout'),
    }


# ── Haupt-Loop ────────────────────────────────────────────────────────────────
print('=== OB-Scalp Filter-Validierung (2 Jahre, Funding + Volume-Proxy) ===')
print(f'Symbole: {SYMBOLS}')
print(f'Funding-Threshold: >= {MIN_FUNDING_RATE} | Volume-Proxy-Threshold: >= {MIN_TAKER_BUY_PCT}\n')

FILTER_COMBOS = [
    ('Kein Filter   (Baseline)', False, False),
    ('Funding only            ', True,  False),
    ('Volume-Proxy only       ', False, True),
    ('Funding + Volume (live) ', True,  True),
]

all_results = {label: [] for label, *_ in FILTER_COMBOS}
all_skipped = {label: {'funding': 0, 'volume': 0} for label, *_ in FILTER_COMBOS}

t_start = time.time()

for s in SYMBOLS:
    t0 = time.time()
    print(f'--- {s} ---')
    print(f'  daily...', end=' ', flush=True)
    daily = bt.fetch_binance_paginated(s, '1d', B_DAILY)
    print(f'{len(daily)}d  4h...', end=' ', flush=True)
    h4    = bt.fetch_binance_paginated(s, '4h', B_4H)
    print(f'{len(h4)}h4  funding...', end=' ', flush=True)
    funding = fetch_funding_paginated(s)
    print(f'{len(funding)} rates  1m+vol (~5min)...', flush=True)
    m1 = fetch_1m_with_volume(s, B_1M)
    print(f'  {s}: {len(m1):,}x1m geladen in {int(time.time()-t0)}s', flush=True)

    for label, use_f, use_v in FILTER_COMBOS:
        trades, sk_f, sk_v = scalp_filtered(s, daily, h4, m1, funding, use_f, use_v)
        all_results[label] += trades
        all_skipped[label]['funding'] += sk_f
        all_skipped[label]['volume']  += sk_v
        st = stats(trades)
        flag = ' ***' if st['wr'] >= 70 else ''
        print(f'  [{label.strip()}] {s}: N={st["n"]:4d}  WR={st["wr"]:.1f}%  avg={st["avg"]:+.3f}%  BE={st["be"]:.1f}%{flag}', flush=True)

    bt._cache.pop(f'{s}_1m_vol', None)
    del m1
    print(f'  {s} fertig in {int(time.time()-t0)}s. 1m-Cache geloescht.\n', flush=True)

print(f'\nAlle Symbole verarbeitet in {int(time.time()-t_start)}s')

# ── Aggregierte Ergebnisse ────────────────────────────────────────────────────
print(f'\n{"="*72}')
print(f' ERGEBNISSE — Gesamt (alle Symbole, {YEARS} Jahre)')
print(f'{"="*72}')
print(f'{"Filter":<30} {"N":>5} {"WR%":>6} {"avgPnL":>8} {"BE%":>6} {"sk_f":>5} {"sk_v":>5} {"Status"}')
print(f'{"-"*72}')

baseline_wr  = None
baseline_n   = None

for label, use_f, use_v in FILTER_COMBOS:
    trades = all_results[label]
    sk     = all_skipped[label]
    st     = stats(trades)
    if baseline_wr is None:
        baseline_wr = st['wr']
        baseline_n  = st['n']
    delta = f'+{st["wr"]-baseline_wr:.1f}%' if st['wr'] >= baseline_wr else f'{st["wr"]-baseline_wr:.1f}%'
    skipped_pct = round((baseline_n - st['n']) / max(baseline_n, 1) * 100, 1) if baseline_n else 0
    status = 'ABOVE BE' if st['above_be'] else 'below BE'
    if st['wr'] >= 70:
        status += ' ***'
    print(f'{label:<30} {st["n"]:>5} {st["wr"]:>5.1f}% {st["avg"]:>+8.3f}% {st["be"]:>5.1f}% '
          f'{sk["funding"]:>5} {sk["volume"]:>5}  {status}  WR-Delta:{delta}  gefiltert:{skipped_pct}%')

print(f'\nLegende: sk_f = durch Funding-Filter geblockt | sk_v = durch Volume-Filter geblockt')
print(f'         *** = WR >= 70%  |  WR-Delta = Verbesserung vs Baseline')

# ── Jahr-Breakdown für "Funding + Volume (live)" ─────────────────────────────
print(f'\n{"="*72}')
print(f' JAHRES-BREAKDOWN — Filter: Funding + Volume (live-identisch)')
print(f'{"="*72}')
live_trades = all_results['Funding + Volume (live) ']
for yr in sorted(set(t['year'] for t in live_trades)):
    yr_t  = [t for t in live_trades if t['year'] == yr]
    st    = stats(yr_t)
    flag  = ' ***' if st['wr'] >= 70 else (' ok' if st['above_be'] else ' !!')
    print(f'  {yr}: N={st["n"]:3d}  WR={st["wr"]:.1f}%  avg={st["avg"]:+.3f}%  BE={st["be"]:.1f}%{flag}')
