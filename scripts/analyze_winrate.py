import json, os, sys
from collections import defaultdict

tmp = os.environ.get('TEMP', '/tmp').replace('\\', '/') + '/bt_full.txt'
with open(tmp, encoding='utf-8') as f:
    lines = f.readlines()

start = next(i for i, l in enumerate(lines) if l.strip() == '[')
trades = json.loads(''.join(lines[start:]))

total = len(trades)
wins  = [t for t in trades if t['pnl_pct'] > 0]
losses = [t for t in trades if t['pnl_pct'] <= 0]
wr_base = len(wins) / total * 100

print(f"\n{'='*60}")
print(f"BASE: {total} trades  WR={wr_base:.1f}%  TP-trades={sum(1 for t in trades if t['result']=='tp')}")
print(f"{'='*60}\n")

# 1. Score breakdown
print("── Score ──────────────────────────────────────────────────")
for score in [8, 9]:
    sub = [t for t in trades if t['score'] == score]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    print(f"  Score {score}: {len(sub):4d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%")

# 2. Symbol breakdown
print("\n── Symbol ─────────────────────────────────────────────────")
for sym in ['BTC','ETH','SOL','XRP','BNB','TAO']:
    sub = [t for t in trades if t['symbol'] == sym]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    print(f"  {sym:4s}: {len(sub):4d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%")

# 3. Result type
print("\n── Result ─────────────────────────────────────────────────")
for result in ['tp', 'sl', 'timeout']:
    sub = [t for t in trades if t['result'] == result]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    print(f"  {result:8s}: {len(sub):4d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%")

# 4. pnl_pct distribution of wins
win_pcts = sorted(t['pnl_pct'] for t in wins)
print(f"\n── Win PnL distribution ───────────────────────────────────")
thresholds = [1, 2, 3, 5, 8, 10]
for thr in thresholds:
    n = sum(1 for p in win_pcts if p >= thr)
    print(f"  pnl_pct >= {thr:2d}%: {n:3d} trades ({n/total*100:.1f}% of all)")

# 5. Bars held on wins vs losses
w_bars = [t.get('bars_held',0) for t in wins if t.get('bars_held') is not None]
l_bars = [t.get('bars_held',0) for t in losses if t.get('bars_held') is not None]
if w_bars: print(f"\n── Hold time ───────────────────────────────────────────────")
if w_bars: print(f"  Wins  avg hold: {sum(w_bars)/len(w_bars):.1f} bars")
if l_bars: print(f"  Losses avg hold: {sum(l_bars)/len(l_bars):.1f} bars")

# 6. Month breakdown (which months are best)
print("\n── Month (signal_ts) ──────────────────────────────────────")
month_stats = defaultdict(lambda: {'n':0, 'w':0})
for t in trades:
    m = t['signal_ts'][:7]
    month_stats[m]['n'] += 1
    if t['pnl_pct'] > 0:
        month_stats[m]['w'] += 1
for m in sorted(month_stats):
    s = month_stats[m]
    if s['n'] >= 5:
        print(f"  {m}: {s['n']:3d} trades  WR={s['w']/s['n']*100:.1f}%")

# 7. High-confidence filter: Score 9 only
print("\n── Filter: Score 9 only ───────────────────────────────────")
score9 = [t for t in trades if t['score'] == 9]
if score9:
    w9 = sum(1 for t in score9 if t['pnl_pct'] > 0)
    avg9 = sum(t['pnl_pct'] for t in score9) / len(score9)
    print(f"  {len(score9)} trades  WR={w9/len(score9)*100:.1f}%  avg={avg9:+.3f}%")
    # Score 9 + min pnl threshold
    for thr_pct in [3, 5, 8]:
        filtered = [t for t in score9 if t['pnl_pct'] >= thr_pct or t['result'] == 'sl']
        wf = sum(1 for t in filtered if t['pnl_pct'] > 0)
        if filtered:
            print(f"    Score9 + SL-distance filter (keeping SL + TP>={thr_pct}%): WR={wf/len(filtered)*100:.1f}%")

# 8. Best combo: Score 9 + specific symbols
print("\n── Score 9 by Symbol ──────────────────────────────────────")
for sym in ['BTC','ETH','SOL','XRP','BNB']:
    sub = [t for t in trades if t['score'] == 9 and t['symbol'] == sym]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    print(f"  Score9 {sym:4s}: {len(sub):3d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%")

# 9. SL distance analysis — wider SL = more room = higher WR?
print("\n── SL distance (sl/entry spread) ──────────────────────────")
for t in trades:
    if t.get('sl') and t.get('entry_price'):
        t['_sl_dist'] = abs(t['entry_price'] - t['sl']) / t['entry_price'] * 100
    else:
        t['_sl_dist'] = None

for bucket, lo, hi in [('<2%', 0, 2), ('2-3%', 2, 3), ('3-5%', 3, 5), ('>5%', 5, 999)]:
    sub = [t for t in trades if t['_sl_dist'] is not None and lo <= t['_sl_dist'] < hi]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    print(f"  SL {bucket}: {len(sub):4d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%")

print("\n── Actionable filter combinations → estimated WR ──────────")
combos = [
    ('Score9 only',           lambda t: t['score']==9),
    ('Score9 + BTC/ETH',      lambda t: t['score']==9 and t['symbol'] in ('BTC','ETH')),
    ('Score9 + SOL/XRP/BNB',  lambda t: t['score']==9 and t['symbol'] in ('SOL','XRP','BNB')),
    ('Score8 + SL<3%',        lambda t: t['score']==8 and t.get('_sl_dist',99)<3),
    ('Score8 + SL>3%',        lambda t: t['score']==8 and t.get('_sl_dist',0)>=3),
    ('Score9 + SL>3%',        lambda t: t['score']==9 and t.get('_sl_dist',0)>=3),
]
for name, fn in combos:
    sub = [t for t in trades if fn(t)]
    if not sub: continue
    w = sum(1 for t in sub if t['pnl_pct'] > 0)
    avg = sum(t['pnl_pct'] for t in sub) / len(sub)
    exp = w/len(sub) * avg + (1-w/len(sub)) * sum(t['pnl_pct'] for t in sub if t['pnl_pct']<=0)/max(1,len(sub)-w)
    print(f"  {name:30s}: {len(sub):4d} trades  WR={w/len(sub)*100:.1f}%  avg={avg:+.3f}%  expectancy={exp:+.3f}%/trade")
