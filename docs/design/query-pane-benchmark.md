# Query inspector benchmark

Run from the repository root:

```sh
bun packages/less/scripts/bench-query-pane.tsx
```

The benchmark opens the production inspector in Ink at 120 × 40, with truecolor and a fake TTY that consumes complete frames. It uses synthetic stored `query` text and its type sidecar, so no daemon or SQL execution is involved. It excludes fixture creation, transcript rendering, offload I/O, terminal emulator paint, and the interactive client's production frame throttle and Ink output-cache hook.

Each case runs in five fresh Bun processes, cycling case order across rounds. Open latency runs from mounting the overlay over a placeholder to the first frame containing the result, not the `Rendering…` placeholder. Scroll latency runs from each of 32 alternating `j`/`k` inputs to its corresponding written frame. A final `G` checks that the last value is reachable but is not included in the scroll timings. CPU is process user + system time; scroll CPU is divided by the number of keys. Memory is the pre-open to first-result-frame change in JSC `heapSize`, process RSS and process RSS high-water mark. The pre-open sample follows a GC; the post-open sample does not force one. Heap is not total process allocation, and RSS deltas are not retained-memory estimates.

## Measurements

Apple M3 Pro, Darwin 25.6.0 arm64, Bun 1.5.0 (`9749a871a`). Each number is the median of five runs; scroll percentiles are calculated within each run first. All fixtures fit under the tool-result byte cap. The multiline fixture has four lines per text value, including a tab and a blank line.

| Fixture | Rows × columns | Open ms before → after | Open CPU ms before → after | Scroll p50 / p95 ms before → after | Scroll CPU ms/key before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 16 × 3 | 27.34 → 19.06 | 73.75 → 39.79 | 2.07 / 3.53 → 2.24 / 4.37 | 5.26 → 6.10 |
| Narrow | 1,000 × 3 | 301.09 → 21.78 | 861.94 → 48.00 | 1.65 / 2.85 → 2.23 / 3.75 | 3.13 → 6.09 |
| Wide | 1,000 × 48 | 2,705.19 → 41.14 | 4,789.96 → 79.47 | 2.08 / 9.61 → 2.36 / 4.58 | 8.56 → 6.69 |
| Multiline | 1,000 × 3 | 354.14 → 23.41 | 985.45 → 51.98 | 2.15 / 4.28 → 2.26 / 4.28 | 4.83 → 6.00 |

| Fixture | JSC heap Δ MiB before → after | RSS Δ MiB before → after | Peak RSS Δ MiB before → after |
| --- | ---: | ---: | ---: |
| Control | 0.01 → 0.01 | 30.41 → 16.31 | 30.30 → 16.58 |
| Narrow | 145.36 → 0.02 | 391.23 → 21.75 | 391.11 → 21.95 |
| Wide | 2,133.28 → 0.12 | 4,141.71 → 85.69 | 4,140.42 → 84.50 |
| Multiline | 140.13 → 0.05 | 522.95 → 23.00 | 522.81 → 23.17 |

The wide pane took 2.71 s and added about 4 GiB RSS at open. Scrolling already rendered only the viewport and was not the bottleneck. The query body now formats straight into styled terminal lines rather than first mounting a full offscreen Ink tree. The existing scroll window mounts only the visible lines. The formatter still processes the whole stored result at open so the scroll extent and jumps to either end remain exact. It does not add a result cap or shorten cell values.
