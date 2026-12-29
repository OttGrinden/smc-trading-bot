"""Runs optimal backtest and saves positive-PnL trades to C:/TradeLogs/positive_pnl_trades.json."""
import subprocess, json, os, sys, datetime

PYTHON = sys.executable
SCRIPT = os.path.join(os.path.dirname(__file__), 'backtest_smc.py')
TMP    = os.environ.get('TEMP', '/tmp').replace('\\', '/') + '/bt_optimal.txt'

print('Running optimal backtest (Score9+SL<1.5%+RR=1.5)...')
r = subprocess.run([
    PYTHON, SCRIPT,
    '--all-symbols', '--year',
    '--mode', 'combined-15m',
    '--max-bars', '48',
    '--tp-rr', '1.5',
    '--pin-bar', '0.70',
    '--score-min', '9',
    '--max-sl-dist', '1.5',
    '--json',
], capture_output=True, text=True, timeout=600,
   env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})

out = r.stdout + r.stderr
with open(TMP, 'w', encoding='utf-8') as f:
    f.write(out)

lines = out.splitlines()
start = next(i for i, l in enumerate(lines) if l.strip() == '[')
trades = json.loads('\n'.join(lines[start:]))

NOTIONAL = 200.0
positives = []
for t in trades:
    pnl_usd = round(NOTIONAL * t['pnl_pct'] / 100, 4)
    if pnl_usd > 0:  # keep all TP trades (SL<1.5%+RR=1.5 max TP=$4.50 — below old $5 threshold)
        positives.append({
            'symbol':          t['symbol'],
            'side':            'long',
            'mode':            t.get('mode', 'combined_4h+15m'),
            'score':           t['score'],
            'signal_ts':       t['signal_ts'],
            'entry_price_usd': t['entry_price'],
            'sl_price':        t.get('sl'),
            'tp_price':        t.get('tp'),
            'result':          t['result'],
            'pnl_pct':         t['pnl_pct'],
            'pnl_usd':         pnl_usd,
            'notional_usd':    NOTIONAL,
            'bars_held':       t.get('bars_held'),
        })

positives.sort(key=lambda x: x['pnl_usd'], reverse=True)
n_total   = len(trades)
n_tp      = sum(1 for t in trades if t['result'] == 'tp')
wr_pct    = round(n_tp / n_total * 100, 1)
total_pnl = round(sum(t['pnl_usd'] for t in positives), 2)

output = {
    'source':     'SMC Bot Backtest — combined 4H+15m Score9+SL<1.5%+RR=1.5',
    'generated_at': datetime.datetime.utcnow().isoformat() + 'Z',
    'parameters': {
        'mode':                 'combined_4h+15m',
        'score_min':            9,
        'max_sl_dist_pct':      1.5,
        'tp_rr':                '1.5:1',
        'max_bars_hold':        '48h',
        'notional_usd_per_trade': NOTIONAL,
        'symbols':              ['BTC', 'ETH', 'SOL', 'XRP', 'BNB'],
    },
    'filter':                   'pnl_usd > 0 (all TP trades; max TP=$4.50 at $200 notional+RR1.5+SL<1.5%)',
    'total_backtest_trades':    n_total,
    'wr_pct':                   wr_pct,
    'break_even_wr_pct':        40.0,
    'positive_gt5_trades':      len(positives),
    'total_positive_pnl_usd':   total_pnl,
    'trades':                   positives,
}

os.makedirs('C:/TradeLogs', exist_ok=True)
with open('C:/TradeLogs/positive_pnl_trades.json', 'w') as f:
    json.dump(output, f, indent=2)

print(json.dumps({
    'saved':           len(positives),
    'total_trades':    n_total,
    'wr_pct':          wr_pct,
    'break_even':      40.0,
    'total_pnl_usd':   total_pnl,
    'top5': [{'symbol': t['symbol'], 'pnl_usd': t['pnl_usd'],
              'date': t['signal_ts'][:10], 'score': t['score']} for t in positives[:5]],
}, indent=2))
