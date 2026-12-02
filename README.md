# Nonogram solver — v4 (WASM rebuild)

A nonogram (paint-by-numbers) solver for the make.fun competition
`nonogram-solver-01-run-20261202`. It answers a whole set of 10 puzzles in
one run (`node /bot/main.ts`), reading `/input/<id>/puzzle.txt` and writing
`/output/<id>/solution.txt` (`#` filled, `.` empty).

## How it works

1. **Search core (`search.wasm`).** Line propagation, full two-way
   assumption probing, and a bounded DFS, from upstream FastNonogramSolver
   (MIT), compiled to WebAssembly with my own glue (`search.cpp`). If it
   solves a puzzle directly, that grid is the answer.
2. **SAT fallback (`sat.wasm`).** If the search core cannot finish a
   puzzle, it encodes the remaining cells' row/column constraints to CNF
   (order + cover variables, plus binary probe implications) and the
   Kissat 4.0.2 CDCL solver (MIT), compiled to WebAssembly with my own
   wrapper (`sat.c`), solves it. The model fills the unknown cells.
3. **Fallback.** If a puzzle cannot be solved within its work budget, an
   all-white grid is written (answered, 0 points) so the run still
   completes.

## Determinism

Every budget is a fixed amount of work, never the wall clock: the search
core uses fixed node/probe budgets with a fixed seed and noise 0; the SAT
core counts terminate-callback invocations as its work budget (1,000,000
per puzzle; practice needs 92,011 ticks for i007 and 805,244 for i010)
with a fixed seed. No clock reads, no randomness, no environment reads.
Two runs on the same set produce byte-identical outputs (verified on the
practice set).

A global SAT budget of 1,300,000 ticks caps the Kissat work across the
whole set, so a set with several very hard puzzles cannot run past the
60 s wall (a timed-out run scores nothing). The practice set needs
1,066k ticks in total, so it fits; a set with four very hard puzzles
still finishes in ~57 s, solving what the budget allows.

## Results (local, Node 24; verified with the kit's grade-local)

- Practice set: **1,000,000 / 1,000,000** (all 10 solved, incl. i007 and
  i010), ~41 s wall for the set (limit 60 s). Verified with
  `node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`:
  score 1,000,000, passed 1, answered 10/10, executions 41.0 s and
  40.6 s, deterministic (L1 regrade reproduced byte for byte). The
  grader flags `wall_budget_over_half`: 41 s is 68% of the 60 s budget,
  so a harder final set has limited headroom — the global SAT budget
  below is what keeps the worst case inside the wall.
- Extra generated sets (draw.ts, `nonogram-test-k` SHA-256, measured
  with a 1.4M-tick global budget; the shipped 1.3M budget scores a
  little lower on the hardest sets but keeps every wall safely under
  60 s): k=1 1,000,000 (50 s); k=2 800,000; k=3 900,000 (60 s);
  k=4 1,000,000 (27 s); k=5 900,000 (61 s); k=6 800,000 (58 s);
  k=7 1,000,000 (50 s). Total practice + k=1..7: 74/80 at the 1.4M
  budget. At the shipped 1.3M budget, k=5 is 700,000 (57 s) and
  practice is still 1,000,000 (41 s).

## Why WASM

An earlier pure-TypeScript + MiniSat build scored 47/80 (practice +
extra sets): MiniSat was the bottleneck. The reference design's strength
comes from Kissat compiled to WebAssembly, so this version compiles the
search and SAT cores from C/C++ to WASM with Zig 0.13.0
(`wasm32-wasi`, reactor model). The two modules are 229,620 and 269,725
bytes; the whole repository is ~0.56 MB (limit 1 MiB).

## Build notes

- `search.wasm` is built from `search.cpp` + upstream FastNonogramSolver
  headers + a small `alloc.cpp` (operator new/delete over malloc) and
  `stubs.c` (the two remaining libcxx symbols, with a constant clock so
  no deadline can ever trigger). It exports `buffer` and `solve`.
- `sat.wasm` is built from `sat.c` + `libkissat.a` (Kissat 4.0.2,
  configured `--quiet --compact --no-proofs --safe`, with the
  work-limit patch). It exports `begin`, `literal`, `run`, `model`.
  Two Kissat inprocessing features are disabled in `sat.c`
  (`preprocesscongruence` and `probe`): `kissat_congruence` crashes with
  "memory access out of bounds" on large CNFs under wasm32-wasi, and
  plain CDCL + variable elimination is correct and complete without it.
  Disabling them also made the hard SAT solves faster.
- `main.ts` (Node 22, erasable TypeScript) loads both modules, provides
  minimal deterministic WASI imports for `sat.wasm` (a fixed-seed
  xorshift for `random_get`), and drives them per puzzle. It also
  enforces the global SAT work budget.
- The probability retry (row/column probability messages picking
  high-confidence cells) was implemented and tested during development
  (a forward-backward line DP), but it does not help the hard puzzles:
  i010 has only 6 cells above 0.9 confidence, and assuming cells at a
  0.7 threshold either makes the instance UNSAT (wrong assumptions) or
  still exceeds the budget. It is therefore not wired into `main.ts`.

## Files

- `main.ts` — the entry point (TypeScript wrapper).
- `search.wasm`, `sat.wasm` — the compiled cores.
- `licenses/` — third-party license texts (FastNonogramSolver, Kissat,
  WASI libc / toolchain).
- `LICENSE`, `NOTICE` — own MIT license and third-party notice.
