#!/usr/bin/env python3
"""Generate the comparison table and absolute-ms chart from recorded runs only."""
import argparse
import html
import json
import math
import statistics
from pathlib import Path


def summary(samples):
    ordered = sorted(samples)
    def percentile(fraction):
        return ordered[max(0, math.ceil(len(ordered) * fraction) - 1)]
    return statistics.median(ordered), percentile(.95), percentile(.99), max(ordered)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--svg", type=Path)
    args = parser.parse_args()
    baseline = json.loads(args.baseline.read_text())
    candidate = json.loads(args.candidate.read_text())
    before = baseline["samplesMS"]
    after = candidate["samplesMS"]
    names = list(dict.fromkeys([*before, *after]))
    print("| Operation | Before p50 ms | After p50 ms | After p95 / max ms |")
    print("|---|---:|---:|---:|")
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="%d" viewBox="0 0 1000 %d">' % (90 + len(names) * 85, 90 + len(names) * 85),
           '<style>text{font:14px system-ui;fill:#202636}.label{font-weight:600}</style>',
           '<rect width="100%" height="100%" fill="white"/>',
           '<text x="20" y="25" class="label">Axo directory: 10,000 sessions / 1,000 projects — wall-clock milliseconds</text>',
           '<text x="20" y="51">Blue: baseline; pink: candidate. Each operation has its own linear axis starting at zero.</text>']
    for index, name in enumerate(names):
        left = summary(before[name]) if name in before else None
        right = summary(after[name]) if name in after else None
        fmt = lambda value: "—" if value is None else f"{value:.6f}"
        print(f"| {name} | {fmt(left[0] if left else None)} | {fmt(right[0] if right else None)} | {fmt(right[1] if right else None)} / {fmt(right[3] if right else None)} |")
        y = 88 + index * 85
        svg.append(f'<text x="20" y="{y}" class="label">{html.escape(name)}</text>')
        upper = max(left[0] if left else 0, right[0] if right else 0, .001)
        for row, (value, color) in enumerate([(left, "#2563eb"), (right, "#db2777")]):
            width = 600 * value[0] / upper if value else 0
            svg.append(f'<rect x="270" y="{y - 12 + row * 25}" width="{width:.3f}" height="17" fill="{color}"/>')
            svg.append(f'<text x="{280 + width:.3f}" y="{y + 1 + row * 25}">{fmt(value[0] if value else None)} ms</text>')
        svg.append(f'<text x="270" y="{y + 51}">0</text><text x="835" y="{y + 51}">{upper:.3f} ms</text>')
    svg.append('</svg>')
    if args.svg:
        args.svg.write_text("\n".join(svg) + "\n")


if __name__ == "__main__":
    main()
