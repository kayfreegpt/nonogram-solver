# Nonogram solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/kayfreegpt/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/kayfreegpt/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

Entry for the [Nonogram solver bounty on make.fun](https://make.fun/bounty/nonogram-solver-01-run-20261202).

A from-scratch nonogram solver (Node 22, `main.ts` at the repo root) that
combines a forward/backward dynamic-programming line solver with a Boolean
threshold encoding solved by MiniSat. If one orientation exhausts its search
budget, the puzzle is rotated 90° clockwise and retried with a fresh solver.
Search budgets are operation counts only (200,000 conflicts / 24,000,000
propagations per direction), never wall-clock time, so two runs produce
byte-identical output.

Local verification with the kit's official scorer: **800,000 on the practice
set** (8 of 10 solved), strictly above the house baseline line-guess 1.0.0
(200,000). Extra generated sets k=1..7 score 700,000–900,000, and every set
is byte-identical across two runs.

## Files

- `main.ts` — entrypoint: reads `/input/<id>/puzzle.txt`, writes
  `/output/<id>/solution.txt` (`#` / `.`, one line per row).
- `minisat.min.js` — MiniSat JavaScript from logic-solver 2.0.1 (see NOTICE
  for the licence and the two numeric patches: fixed search budgets and a
  128 MiB heap).
- `NOTICE` — third-party licences and copyright notices.
- `LICENSE` — MIT.
