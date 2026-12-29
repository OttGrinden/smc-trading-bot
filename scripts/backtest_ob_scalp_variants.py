#!/usr/bin/env python3
"""
backtest_ob_scalp_variants.py — Strukturelle Varianten-Validierung.

Testet 5 Verbesserungs-Varianten vs. Baseline (2 Jahre, 5 Symbole):
  V0  Baseline   — aktuelles System (BTC inkl., kein 15m-Gate, kein FVG)
  V1  NoBTC      — BTC aus SYMBOLS (backtest: WR immer < BE)
  V2  +Gate15m   — 15m Intermediate Gate: bullische 15m Candle in OB-Zone seit 4H-Signal
  V3  +FVG       — OB muss 4H-FVG überlappen (Doppelte Institutions-Markierung)
  V4  Best       — NoBTC + Gate15m + FVG kombiniert

Basis: Mixed-TP-Config (BTC=0.15%, ETH/SOL/BNB/XRP=0.20%), 2h Hold, pin_ratio=0.5
"""
import importlib.util, pathlib, sys, json, bisect, time, urllib.request
from datetime import datetime, timezone

sys.argv = ['x']
_HERE = pathlib.Path(__file__).resolve().parent

spec = importlib.util.spec_from_file_location('bt', _HERE / 'backtest_smc.py')
bt   = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bt)

SYMBOLS_ALL  = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP']
SYMBOLS_NOBTC = ['ETH', 'SOL', 'BNB', 'XRP']
YEARS        = 2
B_DAILY      = YEARS * 365
B_4H         = YEARS * 2200
B_15M        = YEARS * 365 * 24 * 4   # 70,080
B_1M         = YEARS * 365 * 24 * 60  # 1,051,200

SCALP_TP_PCT = {'BTC': 0.15, 'ETH': 0.20, 'SOL': 0.20, 'BNB': 0.20, 'XRP': 0.20}
MAX_BARS_1M  = 120   # 2h hold
PIN_RATIO    = 0.5
SCORE_MIN    = 9
OB_TOP_MULT  = 1.012

BINANCE_KLINES = 'https://api.binance.com/api/v3/klines'

VARIANTS = [
    # (label, symbols, gate_15m, gate_fvg)
    ('V0 Baseline', SYMBOLS_ALL,  False, False),
    ('V1 NoBTC   ', SYMBOLS_NOBTC, False, False),
    ('V2 +15mGate', SYMBOLS_NOBTC, True,  False),
    ('V3 +FVG    ', SYMBOLS_NOBTC, False, True),
    ('V4 Best    ', SYMBOLS_NOBTC, True,  True),
]


def fetch_15m(symbol: str, total: int) -> list:
    """Fetch 15m candles from Binance."""
    key = f'{symbol}_15m_var'
    if key in bt._cache:
        return bt._cache[key]
    pair = symbol.upper() + 'USDT'
    per_page = 1000
    all_raw: list = []
    end_time = None
    while len(all_raw) < total:
        url = f'{BINANCE_KLINES}?symbol={pair}&interval=15m&limit={per_page}'
        if end_time is not None:
            url += f'&endTime={end_time}'
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                page = json.loads(r.read())
        except Exception as e:
            print(f'  [15m_fetch_error] {symbol}: {e}', file=sys.stderr)
            break
        if not page:
            break
        all_raw = page + all_raw
        end_time = int(page[0][0]) - 1
        if len(page) < per_page:
            break
    candles = [{'timestamp': int(r[0]), 'open': float(r[1]), 'high': float(r[2]),
                'low': float(r[3]), 'close': float(r[4])} for r in all_raw]
    candles.sort(key=lambda c: c['timestamp'])
    bt._cache[key] = candles
    return candles


def fvg_overlap_ob(h4s: list, ob_sl: float, ob_top: float) -> bool:
    """True if any bullish 4H FVG (3-candle gap) overlaps with OB zone [ob_sl, ob_top]."""
    for k in range(1, len(h4s) - 1):
        fvg_low  = h4s[k - 1]['high']
        fvg_high = h4s[k + 1]['low']
        if fvg_high > fvg_low:
            if max(fvg_low, ob_sl) < min(fvg_high, ob_top):
                return True
    return False


def check_15m_gate(m15: list, m15ts: list, signal_ts: int, entry_ts: int,
                   ob_sl: float, ob_top: float) -> bool:
    """True if any bullish 15m candle closed inside OB zone after 4H signal fired."""
    start = bisect.bisect_right(m15ts, signal_ts)
    end   = bisect.bisect_right(m15ts, entry_ts)
    for c in m15[start:end]:
        if c['close'] > c['open'] and ob_sl <= c['close'] <= ob_top:
            return True
    return False


def run_scalp_variant(symbol, daily, h4, m15, m1, use_15m_gate=False, use_fvg=False):
    """Core OB-Scalp backtest loop with optional gates."""
    tp_pct = SCALP_TP_PCT.get(symbol, 0.20)
    trades = []
    pending_ob = {}
    last_entry = -99
    last_h4_end = -1
    ema200 = 50_000.0

    h4ts  = [c['timestamp'] for c in h4]
    dts   = [c['timestamp'] for c in daily]
    m15ts = [c['timestamp'] for c in m15] if m15 else []

    skipped_15m = 0
    skipped_fvg = 0

    for j in range(bt.WARMUP_1M, len(m1) - 1):
        if j - last_entry < 60:
            continue
        ts  = m1[j]['timestamp']
        h4e = bisect.bisect_right(h4ts, ts)
        de  = bisect.bisect_right(dts, ts)
        if h4e < 20 or de < bt.WARMUP_DAILY:
            continue

        if h4e != last_h4_end:
            last_h4_end = h4e
            h4s   = h4[:h4e]
            ds    = daily[:de]
            _, piv = bt.find_pivots(ds)
            ema200 = bt.calc_ema([c['close'] for c in ds])
            sig = bt.detect_sweep_reversal_4h(h4s, piv, ema200, symbol)
            if sig and sig['score'] >= 8:
                sl, sw = sig['sl_level'], sig['sweep_level']
                ob_top_v = sw * OB_TOP_MULT
                has_fvg = fvg_overlap_ob(h4s, sl, ob_top_v) if use_fvg else True
                pending_ob[symbol] = {
                    'ts': h4s[-1]['timestamp'], 'sl': sl, 'level': sw,
                    'score': sig['score'], 'ob_top': ob_top_v, 'has_fvg': has_fvg,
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

        # FVG gate
        if use_fvg and not ob['has_fvg']:
            skipped_fvg += 1
            continue

        c = m1[j]
        if not (ob['sl'] <= c['close'] <= ob['ob_top']):
            continue
        if c['close'] <= c['open']:
            continue
        body  = c['close'] - c['open']
        lwick = c['open']  - c['low']
        if body <= 0 or lwick < body * PIN_RATIO:
            continue

        # 15m Intermediate Gate
        if use_15m_gate and m15ts:
            if not check_15m_gate(m15, m15ts, ob['ts'], ts, ob['sl'], ob['ob_top']):
                skipped_15m += 1
                continue

        eb  = j + 1
        if eb >= len(m1):
            continue
        ep  = m1[eb]['open']
        slp = ob['sl'] * 0.999
        sld = ep - slp
        if sld <= 0 or sld / ep * 100 > tp_pct * 3:
            continue

        tp  = ep * (1 + tp_pct / 100)
        out = bt.simulate_exit(m1, eb, ep, slp, tp, MAX_BARS_1M)
        signal_dt = datetime.fromtimestamp(ts / 1000, tz=timezone.utc)
        trades.append({
            'symbol': symbol, 'score': ob['score'],
            'year': signal_dt.year, **out,
            'sl_dist_pct': round(sld / ep * 100, 3),
        })
        del pending_ob[symbol]
        last_entry = eb

    return trades, skipped_15m, skipped_fvg


def stats(trades):
    n = len(trades)
    if n == 0:
        return {'n': 0, 'wr': 0.0, 'avg': 0.0, 'be': 0.0, 'above_be': False}
    n_tp  = sum(1 for t in trades if t['result'] == 'tp')
    wr    = round(n_tp / n * 100, 1)
    avg   = round(sum(t['pnl_pct'] for t in trades) / n, 3)
    sl_v  = [t['sl_dist_pct'] for t in trades if 'sl_dist_pct' in t]
    avsl  = sum(sl_v) / len(sl_v) if sl_v else 0
    sym   = trades[0]['symbol'] if trades else 'UNK'
    tp_p  = SCALP_TP_PCT.get(sym, 0.20)
    rr_a  = tp_p / avsl if avsl > 0 else 0
    be    = round(100 / (1 + rr_a), 1) if rr_a > 0 else 99.0
    return {'n': n, 'wr': wr, 'avg': avg, 'be': be, 'above_be': wr > be,
            'n_tp': n_tp,
            'n_sl': sum(1 for t in trades if t['result'] == 'sl'),
            'n_to': sum(1 for t in trades if t['result'] == 'timeout')}


# ── Main ──────────────────────────────────────────────────────────────────────
print('=== OB-Scalp Varianten-Backtest (2 Jahre, Strukturelle Verbesserungen) ===')
print(f'Varianten: {[v[0] for v in VARIANTS]}')
print(f'TP-Config: BTC=0.15%, ETH/SOL/BNB/XRP=0.20% | 2h Hold | pin_ratio=0.5\n')

all_results = {v[0]: [] for v in VARIANTS}
all_skipped = {v[0]: {'15m': 0, 'fvg': 0} for v in VARIANTS}

t_start = time.time()

for sym in SYMBOLS_ALL:
    t0 = time.time()
    print(f'--- {sym} ---')
    print(f'  daily...', end=' ', flush=True)
    daily = bt.fetch_binance_paginated(sym, '1d', B_DAILY)
    print(f'{len(daily)}d  4h...', end=' ', flush=True)
    h4    = bt.fetch_binance_paginated(sym, '4h', B_4H)
    print(f'{len(h4)}h4  15m...', end=' ', flush=True)
    m15   = fetch_15m(sym, B_15M)
    print(f'{len(m15)}x15m  1m (~6min)...', flush=True)
    m1    = bt.fetch_binance_paginated(sym, '1m', B_1M)
    print(f'  {sym}: {len(m1):,}x1m geladen in {int(time.time()-t0)}s', flush=True)

    for label, symbols, gate15m, gate_fvg in VARIANTS:
        if sym not in symbols:
            print(f'  [{label.strip()}] {sym}: SKIP (NoBTC)', flush=True)
            continue
        trades, sk15, skfvg = run_scalp_variant(
            sym, daily, h4, m15, m1, use_15m_gate=gate15m, use_fvg=gate_fvg
        )
        all_results[label] += trades
        all_skipped[label]['15m']  += sk15
        all_skipped[label]['fvg']  += skfvg
        st   = stats(trades)
        flag = ' ***' if st['wr'] >= 70 else (' ok' if st['above_be'] else ' !!')
        print(f'  [{label.strip()}] {sym}: N={st["n"]:4d}  WR={st["wr"]:.1f}%  '
              f'avg={st["avg"]:+.3f}%  BE={st["be"]:.1f}%  '
              f'sk15={sk15} skFVG={skfvg}{flag}', flush=True)

    bt._cache.pop(f'{sym}_15m_var', None)
    bt._cache.pop(f'{sym}_1m', None)
    del m1
    print(f'  {sym} fertig in {int(time.time()-t0)}s. Cache geloescht.\n', flush=True)

print(f'\nAlle Symbole verarbeitet in {int(time.time()-t_start)}s')

# ── Aggregierte Ergebnisse ────────────────────────────────────────────────────
print(f'\n{"="*80}')
print(f' AGGREGAT — Alle Symbole, {YEARS} Jahre')
print(f'{"="*80}')
print(f'{"Variante":<18} {"N":>5} {"WR%":>6} {"avgPnL":>8} {"BE%":>6} '
      f'{"sk15m":>6} {"skFVG":>6} {"EUR/Jahr":>9} {"Status"}')
print(f'{"-"*80}')

baseline_wr = None
baseline_n  = None

for label, symbols, _, _ in VARIANTS:
    trades = all_results[label]
    sk     = all_skipped[label]
    if not trades:
        print(f'  {label:<18} — keine Trades', flush=True)
        continue
    # Use per-symbol TP for EUR/Jahr estimate
    sym_groups = {}
    for t in trades:
        sym_groups.setdefault(t['symbol'], []).append(t)
    n_yr_total = 0
    eur_yr_total = 0.0
    for s, ts in sym_groups.items():
        tp_p = SCALP_TP_PCT.get(s, 0.20)
        n_yr = len(ts) / YEARS
        avg_pnl = sum(t['pnl_pct'] for t in ts) / len(ts)
        eur_yr_total += n_yr * 200 * avg_pnl / 100
        n_yr_total += n_yr

    st = stats(trades)
    if baseline_wr is None:
        baseline_wr = st['wr']
        baseline_n  = st['n']
    delta   = f'+{st["wr"]-baseline_wr:.1f}%' if st['wr'] >= baseline_wr else f'{st["wr"]-baseline_wr:.1f}%'
    status  = 'ABOVE BE ***' if st['wr'] >= 70 else ('ABOVE BE' if st['above_be'] else 'below BE !!')
    print(f'{label:<18} {st["n"]:>5} {st["wr"]:>5.1f}% {st["avg"]:>+8.3f}% '
          f'{st["be"]:>5.1f}% {sk["15m"]:>6} {sk["fvg"]:>6}  '
          f'{eur_yr_total:>+8.2f}  {status}  WR-Delta:{delta}')

# ── Jahres-Breakdown der besten Variante (V4 Best) ───────────────────────────
best_label = 'V4 Best    '
best_trades = all_results.get(best_label, [])
if best_trades:
    print(f'\n{"="*80}')
    print(f' JAHRES-BREAKDOWN — {best_label.strip()}')
    print(f'{"="*80}')
    for yr in sorted(set(t['year'] for t in best_trades)):
        yr_t = [t for t in best_trades if t['year'] == yr]
        st   = stats(yr_t)
        flag = ' ***' if st['wr'] >= 70 else (' ok' if st['above_be'] else ' !!')
        print(f'  {yr}: N={st["n"]:3d}  WR={st["wr"]:.1f}%  avg={st["avg"]:+.3f}%  '
              f'BE={st["be"]:.1f}%  TP={st["n_tp"]}  SL={st["n_sl"]}  TO={st["n_to"]}{flag}')
