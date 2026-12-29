"""Quick analysis of R/R=1.5 combined-15m results (from cached bt_full.txt or fresh run)."""
import json, os, sys, subprocess

tmp = os.environ.get('TEMP', '/tmp').replace('\\', '/') + '/bt_rr15_full.txt'

# Run backtest if file doesn't exist
if not os.path.exists(tmp):
    print('Running backtest...')
    r = subprocess.run([
        sys.executable, os.path.join(os.path.dirname(__file__), 'backtest_smc.py'),
        '--all-symbols', '--year', '--mode', 'combined-15m',
        '--max-bars', '48', '--tp-rr', '1.5', '--pin-bar', '0.70', '--json'
    ], capture_output=True, text=True, timeout=300,
       env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(r.stdout + r.stderr)

lines = open(tmp, encoding='utf-8').readlines()
start = next(i for i, l in enumerate(lines) if l.strip() == '[')
trades = json.loads(''.join(lines[start:]))

print(f'\nR/R=1.5  combined-15m  48h hold  1 Jahr  —  {len(trades)} Trades')
print('=' * 60)

# Score breakdown
print('\nScore-Breakdown:')
for sc in [8, 9, 10]:
    sub = [t for t in trades if t['score'] == sc]
    if not sub: continue
    wins  = sum(1 for t in sub if t['result'] == 'tp')
    sls   = sum(1 for t in sub if t['result'] == 'sl')
    touts = sum(1 for t in sub if t['result'] == 'timeout')
    wr    = wins / len(sub) * 100
    avg   = sum(t['pnl_pct'] for t in sub) / len(sub)
    be    = 40.0  # break-even WR at R/R=1.5
    flag  = '  *** ABOVE BE' if wr > be else ''
    print(f'  Score {sc}: N={len(sub):4d}  TP={wins:3d}  SL={sls:3d}  TO={touts:3d}  WR={wr:.1f}%  avg={avg:+.3f}%{flag}')

# Symbol breakdown for score 9
print('\nScore-9 by Symbol:')
for sym in ['BTC', 'ETH', 'SOL', 'XRP', 'BNB']:
    sub = [t for t in trades if t['symbol'] == sym and t['score'] == 9]
    if not sub: continue
    wins = sum(1 for t in sub if t['result'] == 'tp')
    wr   = wins / len(sub) * 100
    avg  = sum(t['pnl_pct'] for t in sub) / len(sub)
    flag = '  *' if wr > 40 else ''
    print(f'  {sym:4s}: N={len(sub):3d}  WR={wr:.1f}%  avg={avg:+.3f}%{flag}')

# SL distance for score 9
print('\nScore-9 SL-Distanz:')
s9 = [t for t in trades if t['score'] == 9]
for t in s9:
    if t.get('sl') and t.get('entry_price'):
        t['_sld'] = abs(t['entry_price'] - t['sl']) / t['entry_price'] * 100
    else:
        t['_sld'] = None

for bk, lo, hi in [('<1.5%', 0, 1.5), ('1.5-2.5%', 1.5, 2.5), ('2.5-4%', 2.5, 4), ('>4%', 4, 999)]:
    sub = [t for t in s9 if t.get('_sld') is not None and lo <= t['_sld'] < hi]
    if not sub: continue
    wins = sum(1 for t in sub if t['result'] == 'tp')
    wr   = wins / len(sub) * 100
    avg  = sum(t['pnl_pct'] for t in sub) / len(sub)
    flag = '  *' if wr > 40 else ''
    print(f'  SL {bk}: N={len(sub):3d}  WR={wr:.1f}%  avg={avg:+.3f}%{flag}')

# Best combo: score9 + specific SL distance
print('\nBest Kombis (Score 9):')
combos = [
    ('Score9 alle',              lambda t: t['score'] == 9),
    ('Score9 BTC/ETH',           lambda t: t['score'] == 9 and t['symbol'] in ('BTC','ETH')),
    ('Score9 SOL/XRP/BNB',       lambda t: t['score'] == 9 and t['symbol'] in ('SOL','XRP','BNB')),
    ('Score9 SL<2%',             lambda t: t['score'] == 9 and t.get('_sld') is not None and t['_sld'] < 2),
    ('Score9 SL1.5-2.5%',        lambda t: t['score'] == 9 and t.get('_sld') is not None and 1.5 <= t['_sld'] < 2.5),
    ('Score9 BTC/ETH SL<2.5%',   lambda t: t['score'] == 9 and t['symbol'] in ('BTC','ETH')
                                             and t.get('_sld') is not None and t['_sld'] < 2.5),
]
for t in trades:
    if t.get('sl') and t.get('entry_price'):
        t['_sld'] = abs(t['entry_price'] - t['sl']) / t['entry_price'] * 100
    else:
        t['_sld'] = None

for name, fn in combos:
    sub = [t for t in trades if fn(t)]
    if not sub: continue
    wins = sum(1 for t in sub if t['result'] == 'tp')
    wr   = wins / len(sub) * 100
    avg  = sum(t['pnl_pct'] for t in sub) / len(sub)
    tot  = sum(t['pnl_pct'] for t in sub)
    flag = '  *** PROFITABLE' if wr > 40 and avg > 0 else ''
    print(f'  {name:30s}: N={len(sub):3d}  WR={wr:.1f}%  avg={avg:+.3f}%  tot={tot:+.1f}%{flag}')
