import json, os

tmp = os.environ.get('TEMP', '/tmp').replace('\\', '/') + '/bt_output.txt'
with open(tmp, encoding='utf-8') as f:
    lines = f.readlines()

start = next(i for i, l in enumerate(lines) if l.strip() == '[')
trades = json.loads(''.join(lines[start:]))

pos = [t for t in trades if t['pnl_pct'] > 0]
pos.sort(key=lambda x: x['pnl_pct'], reverse=True)
print(f"Total: {len(trades)}, Positive: {len(pos)}")
if trades:
    print(f"Max pnl_pct: {max(t['pnl_pct'] for t in trades):.3f}%")
if pos:
    print("Top 5 pnl_pct:", [round(t['pnl_pct'], 3) for t in pos[:5]])
    print("Sample:", json.dumps(pos[0], indent=2))
