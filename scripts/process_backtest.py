import json, os, sys

tmp = os.environ.get('TEMP', '/tmp').replace('\\', '/') + '/bt_output.txt'
with open(tmp, encoding='utf-8') as f:
    lines = f.readlines()

start = next(i for i, l in enumerate(lines) if l.strip() == '[')
raw = ''.join(lines[start:])
trades = json.loads(raw)

NOTIONAL_USD = 200.0  # 20% of ~$1000 free cash (Execution Rule: 20-30% des freien Cash)
positives = []
for t in trades:
    pnl_usd = round(NOTIONAL_USD * t['pnl_pct'] / 100, 4)
    if pnl_usd > 5.0:
        positives.append({
            'symbol':          t['symbol'],
            'side':            'long',
            'mode':            t.get('mode', 'combined_4h+1h'),
            'score':           t['score'],
            'signal_ts':       t['signal_ts'],
            'entry_price_usd': t['entry_price'],
            'sl_price':        t.get('sl'),
            'tp_price':        t.get('tp'),
            'result':          t['result'],
            'pnl_pct':         t['pnl_pct'],
            'pnl_usd':         pnl_usd,
            'notional_usd':    NOTIONAL_USD,
            'bars_held':       t.get('bars_held'),
        })

positives.sort(key=lambda x: x['pnl_usd'], reverse=True)
total_pnl = round(sum(t['pnl_usd'] for t in positives), 2)

output = {
    'source': 'SMC Bot Backtest — combined 4H+1H (alle Symbole)',
    'generated_at': __import__('datetime').datetime.utcnow().isoformat() + 'Z',
    'parameters': {
        'mode': 'combined_4h+1h',
        'pin_threshold': 0.70,
        'tp_rr': '2.0:1',
        'max_bars_hold': 48,
        'notional_usd_per_trade': NOTIONAL_USD,
        'symbols': ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'TAO'],
    },
    'filter': 'pnl_usd > 5.00 USD',
    'total_backtest_trades': len(trades),
    'positive_gt5_trades': len(positives),
    'total_positive_pnl_usd': total_pnl,
    'trades': positives,
}

with open('C:/TradeLogs/smc_backtest_positive_pnl_5usd.json', 'w') as f:
    json.dump(output, f, indent=2)

print(json.dumps({
    'saved': len(positives),
    'total_trades': len(trades),
    'total_pnl_usd': total_pnl,
    'top5': [{'symbol': t['symbol'], 'pnl_usd': t['pnl_usd'], 'date': t['signal_ts'][:10],
              'score': t['score'], 'result': t['result']} for t in positives[:5]]
}, indent=2))
