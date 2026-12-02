// Nonogram solver — DP line solving + Boolean threshold encoding + MiniSat.
//
// Algorithm (reimplemented from the prose design notes for this bounty):
//  1. Row/column line solver: forward+backward DP over "cells consumed p,
//     blocks placed j". A cell can be consumed white, or a black block of
//     matching length plus its mandatory following white separator. Only
//     transitions that can reach start -> end are kept. Each block's feasible
//     starts and each cell's supportable colours are recorded; determined
//     cells propagate to crossing lines until stable.
//  2. Boolean threshold encoding for the whole grid: one Boolean per cell,
//     shared by rows and columns. For each block j a threshold variable
//     T(j,p) = "block j starts at or before p". Extra movable space
//     S = n - total block length - max(0, m-1) is shared as the offset range
//     from each block's leftmost legal position; thresholds below the
//     leftmost position are constantly false, at/after the rightmost
//     constantly true.
//  3. Thresholds are monotone per block; each later block's offset is >= the
//     earlier block's offset (>= 1 white cell gap). DP-determined cells become
//     unit clauses; DP-excluded starts p add "T(j,p) implies T(j,p-1)".
//  4. Cell-colour rules: if T(j,p) is true and T(j,p-l) is false with block
//     length l, cell p is black; if T(j,p-l) is true and the next block has
//     not started at p, cell p is white. Before the first block and after the
//     last block all white; a line with no blocks is all white.
//  5. Solved with the conflict-learning MiniSat JavaScript from logic-solver
//     2.0.1 (vendored as minisat.min.js; see NOTICE). Per puzzle per
//     direction the search budget is 200,000 conflicts / 24,000,000
//     propagations, enforced by constants patched into the vendored file:
//     the stock _solve resets both budgets to -1 (unlimited), so the two
//     reset sites now write the budget values instead. MiniSat's linear
//     memory is 128 MiB (patched TOTAL_MEMORY default). Variable order and
//     clause order are deterministic: threshold variables first (rows, then
//     columns), cell variables after them, so MiniSat branches on block
//     positions before single cells; clauses are added rows before columns.
//  6. First pass in the original orientation, rows encoded before columns.
//     If the budget exhausts, the puzzle is rotated 90 degrees clockwise and
//     retried with a fresh solver and the same budget. New row clues =
//     original column clues each reversed; new column clues = original row
//     clues in reverse order. On success restore with
//     original[y][x] = rotated[x][height-1-y]. If both directions fail, a
//     correctly-sized all-white grid is still written (0 points for that
//     instance, but the instance counts as answered).
//  7. Budgets are by operation counts, never by wall clock. Deterministic:
//     no clock reads, no environment reads except the kit's input/output
//     directory overrides, no files outside /bot, /input, /output, /tmp.
//
// Usage (grader): node /bot/main.ts  (Node 22, erasable TypeScript only)
// Local: MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// MiniSat (vendored logic-solver 2.0.1 MiniSat JavaScript, minisat.min.js).
// A minimal wrapper: integer clauses in, boolean out. No underscore needed.
// ---------------------------------------------------------------------------

type MiniSatHandle = {
  ensureVar(v: number): void;
  /** Add a clause of MiniSat literals (positive int = var true, negative = var false).
   *  Answers false when the clause already makes the problem unsatisfiable. */
  addClause(terms: number[]): boolean;
  /** Solve within the patched-in budgets. False = UNSAT or budget exhausted. */
  solve(): boolean;
  /** 1-based solution values (index 0 unused); only meaningful after solve() true. */
  solution(): boolean[];
};

function makeMiniSat(): MiniSatHandle {
  const req = createRequire(import.meta.url);
  const factory = req('./minisat.min.js') as () => any;
  const C = factory();
  C._createTheSolver();
  return {
    ensureVar(v: number): void {
      C._ensureVar(v);
    },
    addClause(terms: number[]): boolean {
      const sp = C.Runtime.stackSave();
      try {
        const ptr = C.allocate((terms.length + 1) * 4, 'i32', C.ALLOC_STACK);
        for (let i = 0; i < terms.length; i++) C.setValue(ptr + i * 4, terms[i], 'i32');
        C.setValue(ptr + terms.length * 4, 0, 'i32');
        return C._addClause(ptr) ? true : false;
      } finally {
        C.Runtime.stackRestore(sp);
      }
    },
    solve(): boolean {
      return C._solve() ? true : false;
    },
    solution(): boolean[] {
      const n = C._getNumVars() as number;
      const solPtr = C._getSolution() as number;
      const out = new Array<boolean>(n + 1).fill(false);
      for (let i = 0; i < n; i++) out[i + 1] = C.getValue(solPtr + i, 'i8') === 0;
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Puzzle model
// ---------------------------------------------------------------------------

type Clue = number[]; // block lengths; [] = empty line (clue "0")
type Puzzle = { width: number; height: number; rows: Clue[]; cols: Clue[] };

export function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const parts = lines[0]!.trim().split(/\s+/).map(Number);
  const width = parts[0]!;
  const height = parts[1]!;
  const clue = (l: string): Clue => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

/** Rotate a puzzle 90 degrees clockwise. New row clues = original column
 *  clues each reversed; new column clues = original row clues in reverse order. */
export function rotatePuzzleCW(p: Puzzle): Puzzle {
  const rows = p.cols.map((c) => [...c].reverse());
  const cols = [...p.rows].reverse().map((c) => [...c]);
  return { width: p.height, height: p.width, rows, cols };
}

/** Restore a solved rotated grid: original[y][x] = rotated[x][height-1-y]. */
export function restoreGrid(rot: boolean[][], origWidth: number, origHeight: number): boolean[][] {
  const out: boolean[][] = [];
  for (let y = 0; y < origHeight; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < origWidth; x++) row.push(rot[x]![origHeight - 1 - y]!);
    out.push(row);
  }
  return out;
}

function clueOfLine(cells: boolean[]): number[] {
  const out: number[] = [];
  let run = 0;
  for (const c of cells) {
    if (c) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

export function verifyGrid(p: Puzzle, g: boolean[][]): boolean {
  const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < p.height; y++) if (!same(clueOfLine(g[y]!), p.rows[y]!)) return false;
  for (let x = 0; x < p.width; x++) {
    const col: boolean[] = [];
    for (let y = 0; y < p.height; y++) col.push(g[y]![x]!);
    if (!same(clueOfLine(col), p.cols[x]!)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Line DP: forward+backward over (cells consumed, blocks placed).
// cells: -1 unknown, 0 white, 1 black.
// ---------------------------------------------------------------------------

type LineInfo = {
  canWhite: Uint8Array;
  canBlack: Uint8Array;
  /** feasibleStarts[j][s] = block j may start at cell s. */
  feasibleStarts: boolean[][];
  consistent: boolean;
};

export function solveLineDP(cells: Int8Array, clue: Clue): LineInfo {
  const n = cells.length;
  const m = clue.length;
  const whiteable = (i: number): boolean => cells[i] !== 1;
  const blackable = (i: number): boolean => cells[i] !== 0;
  const blackBad = new Int32Array(n + 1);
  const whiteBad = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    blackBad[i + 1] = blackBad[i] + (cells[i] === 0 ? 1 : 0);
    whiteBad[i + 1] = whiteBad[i] + (cells[i] === 1 ? 1 : 0);
  }
  const allBlackable = (a: number, b: number): boolean => blackBad[b]! - blackBad[a]! === 0;
  const allWhiteable = (a: number, b: number): boolean => whiteBad[b]! - whiteBad[a]! === 0;

  // fwd[p][j]: first j blocks fit in cells [0, p). bwd[p][j]: blocks j..m-1 fit in [p, n).
  const W = m + 1;
  const fwd = new Uint8Array((n + 1) * W);
  fwd[0] = 1;
  for (let p = 0; p <= n; p++) {
    for (let j = 0; j <= m; j++) {
      if (p === 0 && j === 0) continue;
      let ok = false;
      if (p > 0 && fwd[(p - 1) * W + j] === 1 && whiteable(p - 1)) ok = true; // consume a white cell
      if (!ok && j > 0) {
        // place block j-1 so it ends at p
        const len = clue[j - 1]!;
        const s = p - len;
        if (s >= 0 && allBlackable(s, p)) {
          if (j === 1) {
            if (fwd[s * W] === 1) ok = true;
          } else if (s >= 1 && whiteable(s - 1) && fwd[(s - 1) * W + j - 1] === 1) {
            ok = true; // separator cell s-1 white, first j-1 blocks in [0, s-1)
          }
        }
      }
      fwd[p * W + j] = ok ? 1 : 0;
    }
  }
  const bwd = new Uint8Array((n + 1) * W);
  bwd[n * W + m] = 1;
  for (let p = n; p >= 0; p--) {
    for (let j = m; j >= 0; j--) {
      if (p === n && j === m) continue;
      let ok = false;
      if (p < n && bwd[(p + 1) * W + j] === 1 && whiteable(p)) ok = true; // consume a white cell
      if (!ok && j < m) {
        // place block j starting at p
        const len = clue[j]!;
        const e = p + len;
        if (e <= n && allBlackable(p, e)) {
          if (j === m - 1) {
            if (bwd[e * W + m] === 1) ok = true;
          } else if (e < n && whiteable(e) && bwd[(e + 1) * W + j + 1] === 1) {
            ok = true; // separator cell e white, remaining blocks in [e+1, n)
          }
        }
      }
      bwd[p * W + j] = ok ? 1 : 0;
    }
  }

  const consistent = fwd[n * W + m] === 1;
  const canWhite = new Uint8Array(n);
  const canBlack = new Uint8Array(n);
  const feasibleStarts: boolean[][] = [];
  for (let j = 0; j < m; j++) {
    const len = clue[j]!;
    const starts = new Array<boolean>(n).fill(false);
    for (let s = 0; s + len <= n; s++) {
      const left = j === 0 ? fwd[s * W] === 1 : s >= 1 && whiteable(s - 1) && fwd[(s - 1) * W + j] === 1;
      const e = s + len;
      const right =
        j === m - 1 ? bwd[e * W + m] === 1 : e < n && whiteable(e) && bwd[(e + 1) * W + j + 1] === 1;
      if (left && right && allBlackable(s, e)) {
        starts[s] = true;
        for (let c = s; c < e; c++) canBlack[c] = 1;
      }
    }
    feasibleStarts.push(starts);
  }
  for (let c = 0; c < n; c++) {
    for (let j = 0; j <= m; j++) {
      if (fwd[c * W + j] === 1 && bwd[(c + 1) * W + j] === 1) {
        canWhite[c] = 1;
        break;
      }
    }
  }
  return { canWhite, canBlack, feasibleStarts, consistent };
}

/** Line solving to a fixed point on `grid` (changed in place).
 *  -1 unknown, 0 white, 1 black. */
export function lineSolveGrid(puzzle: Puzzle, grid: Int8Array): 'solved' | 'stuck' | 'contradiction' {
  const { width: W, height: H } = puzzle;
  const rowDirty = new Uint8Array(H).fill(1);
  const colDirty = new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const colBuf = new Int8Array(H);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      for (let x = 0; x < W; x++) rowBuf[x] = grid[y * W + x]!;
      const info = solveLineDP(rowBuf, puzzle.rows[y]!);
      if (!info.consistent) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] !== -1) continue;
        const w = info.canWhite[x] === 1;
        const b = info.canBlack[x] === 1;
        if (!w && !b) return 'contradiction';
        if (b && !w) {
          grid[y * W + x] = 1;
          colDirty[x] = 1;
          more = true;
        } else if (w && !b) {
          grid[y * W + x] = 0;
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + x]!;
      const info = solveLineDP(colBuf, puzzle.cols[x]!);
      if (!info.consistent) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] !== -1) continue;
        const w = info.canWhite[y] === 1;
        const b = info.canBlack[y] === 1;
        if (!w && !b) return 'contradiction';
        if (b && !w) {
          grid[y * W + x] = 1;
          rowDirty[y] = 1;
          more = true;
        } else if (w && !b) {
          grid[y * W + x] = 0;
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === -1) return 'stuck';
  return 'solved';
}

// ---------------------------------------------------------------------------
// SAT threshold encoding
// ---------------------------------------------------------------------------

type EncodedLine = {
  n: number;
  clue: Clue;
  cells: number[]; // cell variable per position
  S: number; // extra movable space
  L: number[]; // leftmost start per block
  tBase: number[]; // first threshold var per block (p = L_j .. L_j+S-1)
  info: LineInfo;
};

/** Add a clause whose terms may be MiniSat literals or constants.
 *  'T' = constant-true literal (clause is a tautology, skipped);
 *  'F' = constant-false literal (dropped). An empty remainder is UNSAT. */
function addClauseTerms(sat: MiniSatHandle, terms: (number | 'T' | 'F')[]): boolean {
  const lits: number[] = [];
  for (const t of terms) {
    if (t === 'T') return true;
    if (t === 'F') continue;
    lits.push(t);
  }
  if (lits.length === 0) return false;
  return sat.addClause(lits);
}

function encodeLine(sat: MiniSatHandle, line: EncodedLine): boolean {
  const { n, clue, cells, S, L, tBase, info } = line;
  const m = clue.length;
  // Threshold literal T(j,p), positive = "block j starts at or before p".
  const tLit = (j: number, p: number, positive: boolean): number | 'T' | 'F' => {
    const Lj = L[j]!;
    if (p < Lj) return positive ? 'F' : 'T';
    if (p >= Lj + S) return positive ? 'T' : 'F';
    const v = tBase[j]! + (p - Lj);
    return positive ? v : -v;
  };
  for (let j = 0; j < m; j++) {
    const Lj = L[j]!;
    // Monotonicity: T(j,p) -> T(j,p+1).
    for (let p = Lj; p <= Lj + S - 2; p++) {
      if (!addClauseTerms(sat, [tLit(j, p, false), tLit(j, p + 1, true)])) return false;
    }
    // Later block's offset >= earlier block's offset (at least one white gap).
    if (j + 1 < m) {
      const Lj1 = L[j + 1]!;
      for (let q = 0; q <= S - 1; q++) {
        if (!addClauseTerms(sat, [tLit(j + 1, Lj1 + q, false), tLit(j, Lj + q, true)])) return false;
      }
    }
  }
  // Cell colours.
  // Rule A (black): covered by block j, i.e. T(j,x) and not T(j,x-len), -> black.
  // Rule B (white): in a gap, i.e. block j has ended (T(j,x-len)) and the
  // next block has not started at x (not T(j+1,x)), -> white. Before the
  // first block and after the last block all white. Together C <=> covered.
  for (let x = 0; x < n; x++) {
    const C = cells[x]!;
    if (m === 0) {
      if (!addClauseTerms(sat, [-C])) return false; // empty line: all white
      continue;
    }
    for (let j = 0; j < m; j++) {
      const len = clue[j]!;
      if (!addClauseTerms(sat, [tLit(j, x, false), tLit(j, x - len, true), C])) return false;
    }
    if (!addClauseTerms(sat, [tLit(0, x, true), -C])) return false;
    for (let j = 0; j < m - 1; j++) {
      const len = clue[j]!;
      if (!addClauseTerms(sat, [tLit(j, x - len, false), tLit(j + 1, x, true), -C])) return false;
    }
    const lastLen = clue[m - 1]!;
    if (!addClauseTerms(sat, [tLit(m - 1, x - lastLen, false), -C])) return false;
  }
  // DP-excluded starts: T(j,p) -> T(j,p-1).
  for (let j = 0; j < m; j++) {
    const Lj = L[j]!;
    const starts = info.feasibleStarts[j]!;
    for (let p = Lj; p <= Lj + S; p++) {
      if (!starts[p]) {
        if (!addClauseTerms(sat, [tLit(j, p, false), tLit(j, p - 1, true)])) return false;
      }
    }
  }
  return true;
}

/** Solve one direction (no rotation). Returns the grid or null. */
export function solveDirection(puzzle: Puzzle): boolean[][] | null {
  const { width: W, height: H } = puzzle;
  const grid = new Int8Array(W * H).fill(-1);
  const status = lineSolveGrid(puzzle, grid);
  if (status === 'contradiction') return null;
  if (status === 'solved') {
    const out: boolean[][] = [];
    for (let y = 0; y < H; y++) {
      const row: boolean[] = [];
      for (let x = 0; x < W; x++) row.push(grid[y * W + x] === 1);
      out.push(row);
    }
    return verifyGrid(puzzle, out) ? out : null;
  }

  // Fresh SAT solver; rows encoded before columns. Threshold variables are
  // numbered first (rows, then columns), cell variables after them: MiniSat
  // branches on the lowest-numbered undecided variables first, and branching
  // on block positions propagates far more strongly than on single cells.
  const sat = makeMiniSat();
  let nextVar = 1;
  const layoutOf = (n: number, clue: Clue): { S: number; L: number[]; tBase: number[] } => {
    const m = clue.length;
    const total = clue.reduce((a, b) => a + b, 0);
    const S = n - total - Math.max(0, m - 1);
    const L: number[] = [];
    const tBase: number[] = [];
    let left = 0;
    for (let j = 0; j < m; j++) {
      L.push(left);
      tBase.push(nextVar);
      nextVar += Math.max(0, S);
      left += clue[j]! + 1;
    }
    return { S, L, tBase };
  };
  const rowLayouts = puzzle.rows.map((c) => layoutOf(W, c));
  const colLayouts = puzzle.cols.map((c) => layoutOf(H, c));
  const cellBase = nextVar;
  const cellVar = (y: number, x: number): number => cellBase + y * W + x;
  nextVar = cellBase + W * H;

  // DP-determined cells become unit clauses (row-major).
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = grid[y * W + x]!;
      if (v === 1) {
        if (!sat.addClause([cellVar(y, x)])) return null;
      } else if (v === 0) {
        if (!sat.addClause([-cellVar(y, x)])) return null;
      }
    }
  }

  const buildLine = (
    n: number,
    clue: Clue,
    cells: number[],
    lineCells: Int8Array,
    layout: { S: number; L: number[]; tBase: number[] },
  ): EncodedLine => {
    const info = solveLineDP(lineCells, clue);
    return { n, clue, cells, S: layout.S, L: layout.L, tBase: layout.tBase, info };
  };

  const rowBuf = new Int8Array(W);
  const colBuf = new Int8Array(H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) rowBuf[x] = grid[y * W + x]!;
    const cells: number[] = [];
    for (let x = 0; x < W; x++) cells.push(cellVar(y, x));
    if (!encodeLine(sat, buildLine(W, puzzle.rows[y]!, cells, rowBuf, rowLayouts[y]!))) {
      return null;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + x]!;
    const cells: number[] = [];
    for (let y = 0; y < H; y++) cells.push(cellVar(y, x));
    if (!encodeLine(sat, buildLine(H, puzzle.cols[x]!, cells, colBuf, colLayouts[x]!))) {
      return null;
    }
  }
  sat.ensureVar(nextVar - 1);

  const solved = sat.solve();
  if (!solved) {
    return null; // UNSAT or budget exhausted
  }
  const sol = sat.solution();
  const out: boolean[][] = [];
  for (let y = 0; y < H; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < W; x++) row.push(sol[cellVar(y, x)] === true);
    out.push(row);
  }
  return verifyGrid(puzzle, out) ? out : null;
}

export function solvePuzzle(puzzle: Puzzle): boolean[][] {
  const d1 = solveDirection(puzzle);
  if (d1) return d1;
  const rot = rotatePuzzleCW(puzzle);
  const d2 = solveDirection(rot);
  if (d2) return restoreGrid(d2, puzzle.width, puzzle.height);
  return Array.from({ length: puzzle.height }, () => new Array<boolean>(puzzle.width).fill(false));
}

// ---------------------------------------------------------------------------
// Entry point: /input/<id>/puzzle.txt -> /output/<id>/solution.txt
// ---------------------------------------------------------------------------

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const dir = join(I, id);
    const puzzlePath = join(dir, 'puzzle.txt');
    if (!existsSync(puzzlePath)) continue;
    try {
      const puzzle = parsePuzzle(readFileSync(puzzlePath, 'utf8'));
      const grid = solvePuzzle(puzzle);
      const lines = grid.map((row) => row.map((c) => (c ? '#' : '.')).join(''));
      mkdirSync(join(O, id), { recursive: true });
      writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
    } catch {
      // Never let one instance kill the whole set: fall back to all-white
      // when the puzzle parsed but solving threw.
      try {
        const puzzle = parsePuzzle(readFileSync(puzzlePath, 'utf8'));
        const lines = Array.from({ length: puzzle.height }, () => '.'.repeat(puzzle.width));
        mkdirSync(join(O, id), { recursive: true });
        writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
      } catch {
        // Unparseable instance: leave it unanswered rather than crash.
      }
    }
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
