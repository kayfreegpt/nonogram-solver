// main.ts — nonogram solver (v4): line propagation + probing + bounded DFS
// in a WASM search core, CDCL fallback in a WASM Kissat core.
//
// Runs as `node /bot/main.ts` (Node 22, erasable TypeScript only). It reads
// /input/<id>/puzzle.txt for i001..i010 and writes /output/<id>/solution.txt
// ('#' filled, '.' empty, one line per row). One run answers a whole set.
//
// Determinism: every budget is a fixed amount of work, never the wall clock.
// The search core uses fixed node/probe budgets with a fixed RNG seed and
// noise 0; the SAT core counts terminate-callback invocations as its work
// budget (fixed seed). No Date, no Math.random, no environment reads. Two
// runs on the same set produce byte-identical outputs.
//
// Third-party components (see LICENSE / NOTICE):
// - FastNonogramSolver (MIT) — line propagation + probing + DFS core,
//   compiled to search.wasm from upstream C++ with my own glue (search.cpp).
// - Kissat 4.0.2 (MIT) — CDCL SAT solver, compiled to sat.wasm with my own
//   wrapper (sat.c). The work-limit patch makes kissat_set_terminate
//   effective inside the search loop.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Input/output locations: the grader mounts them at /input and /output;
// the kit's local drivers (and its own generator/scorer) redirect them
// through these env vars instead. Reading them only locates the
// directories; the answers do not depend on them.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

// ---- fixed work budgets (never the clock) ----
const DFS_NODES = 0; // search-core DFS node budget per puzzle (0 = rely on
// probing + SAT; the DFS did not solve the hard puzzles and cost ~3.8 s
// each, while puzzles probing almost solves finish in SAT by unit
// propagation). The search core still does propagation + full probing.
const DFS_WORK = 40000000; // search-core probe-work budget per puzzle
const SAT_TICKS = 1000000; // Kissat terminate-callback budget per puzzle
// Practice ticks actually needed: i007 92,011; i010 805,244.
// GLOBAL_SAT_TICKS caps the Kissat work across the whole set, so a set
// with several very hard puzzles cannot run past the 60 s wall (a timed-out
// run scores nothing). The practice set needs 1,066k ticks in total, so
// 1,200k leaves it room while bounding the worst case to ~50 s of SAT.
const GLOBAL_SAT_TICKS = 1300000;
let satTicksLeft = GLOBAL_SAT_TICKS;

// ---- deterministic xorshift for the WASI random_get import ----
// Kissat's own RNG is seeded via its "seed" option; random_get is only a
// stub the WASI libc requires. Fixed seed, so the sequence is identical
// on every run.
let rngState = 0x12345678;
function xorshift32(): number {
  rngState ^= (rngState << 13) & 0xffffffff;
  rngState ^= rngState >>> 17;
  rngState ^= (rngState << 5) & 0xffffffff;
  return rngState >>> 0;
}

// ---- load the WASM cores ----
const searchBytes = fs.readFileSync(path.join(HERE, "search.wasm"));
const satBytes = fs.readFileSync(path.join(HERE, "sat.wasm"));

const searchInst = await WebAssembly.instantiate(searchBytes, {});
const search = searchInst.instance.exports as unknown as {
  memory: WebAssembly.Memory;
  buffer: () => number;
  _initialize: () => void;
  solve: (dfsNodes: number, dfsWork: number) => number;
};
search._initialize();

let satMem: WebAssembly.Memory | null = null;
const satImports = {
  wasi_snapshot_preview1: {
    fd_close: () => 0,
    fd_fdstat_get: () => 0,
    fd_seek: () => 0,
    fd_write: () => 0,
    random_get: (ptr: number, len: number): number => {
      if (satMem) {
        const u8 = new Uint8Array(satMem.buffer);
        for (let i = 0; i < len; i++) u8[ptr + i] = xorshift32() & 0xff;
      }
      return 0;
    },
  },
};
const satInst = await WebAssembly.instantiate(satBytes, satImports);
const sat = satInst.instance.exports as unknown as {
  memory: WebAssembly.Memory;
  _initialize: () => void;
  begin: (nvars: number) => number;
  literal: (lit: number) => void;
  run: (limit: number) => number;
  model: (v: number) => number;
  ticks_used: () => number;
};
satMem = sat.memory;
sat._initialize();

// ---- search-core buffer helpers ----
const sBuf = search.buffer();
function sView(): { dv: DataView; u8: Uint8Array } {
  // Re-create views after every call: WASM memory growth detaches them.
  return { dv: new DataView(search.memory.buffer), u8: new Uint8Array(search.memory.buffer) };
}

type Puzzle = { W: number; H: number; rows: number[][]; cols: number[][] };

function parsePuzzle(text: string): Puzzle {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const [W, H] = lines[0].trim().split(/\s+/).map(Number);
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let r = 0; r < H; r++)
    rows.push(lines[1 + r].trim().split(/\s+/).map(Number).filter((x) => x !== 0));
  for (let c = 0; c < W; c++)
    cols.push(lines[1 + H + c].trim().split(/\s+/).map(Number).filter((x) => x !== 0));
  return { W, H, rows, cols };
}

// Write the puzzle (and an optional pre-assigned grid) into the search
// buffer, run solve(), and return the status plus the output views.
function runSearch(p: Puzzle, preset: Int8Array | null): { status: number; known: number; nvars: number; nclauses: number; nlit: number; grid: Int8Array; lits: Int32Array } {
  let { dv, u8 } = sView();
  dv.setInt32(sBuf + 0, p.W, true);
  dv.setInt32(sBuf + 4, p.H, true);
  dv.setInt32(sBuf + 8, 0, true);
  dv.setInt32(sBuf + 12, 0, true);
  let off = 16;
  for (const cl of p.rows) {
    dv.setInt32(sBuf + off, cl.length, true);
    off += 4;
    for (const v of cl) {
      dv.setInt32(sBuf + off, v, true);
      off += 4;
    }
  }
  for (const cl of p.cols) {
    dv.setInt32(sBuf + off, cl.length, true);
    off += 4;
    for (const v of cl) {
      dv.setInt32(sBuf + off, v, true);
      off += 4;
    }
  }
  for (let i = 0; i < p.W * p.H; i++) u8[sBuf + off + i] = preset ? (preset[i] === -1 ? 255 : preset[i]) : 255;
  const status = search.solve(DFS_NODES, DFS_WORK);
  ({ dv, u8 } = sView());
  const known = dv.getInt32(sBuf + 4, true);
  const nvars = dv.getInt32(sBuf + 8, true);
  const nclauses = dv.getInt32(sBuf + 12, true);
  const nlit = dv.getInt32(sBuf + 16, true);
  const gridBytes = p.W * p.H;
  const grid = Int8Array.from(u8.slice(sBuf + 20, sBuf + 20 + gridBytes));
  // The WASM buffer stores -1 as 255; convert back.
  for (let i = 0; i < grid.length; i++) if (grid[i] === -1) grid[i] = -1;
  const cnfOff = sBuf + 20 + ((gridBytes + 3) & ~3);
  const lits = nlit > 0 ? Int32Array.from(new Int32Array(search.memory.buffer, cnfOff, nlit)) : new Int32Array(0);
  return { status, known, nvars, nclauses, nlit, grid, lits };
}

// Solve one puzzle; returns the grid as '#' / '.' rows.
function solvePuzzle(p: Puzzle): string[] {
  const allWhite = (): string[] => Array.from({ length: p.H }, () => ".".repeat(p.W));
  const gridToRows = (g: Int8Array): string[] => {
    const rows: string[] = [];
    for (let r = 0; r < p.H; r++) {
      let row = "";
      for (let c = 0; c < p.W; c++) row += g[r * p.W + c] === 1 ? "#" : ".";
      rows.push(row);
    }
    return rows;
  };

  const first = runSearch(p, null);
  if (first.status === 1) {
    // Solved by the search core.
    return gridToRows(first.grid);
  }
  if (first.status !== 2) {
    // CONFLICT / ABORT: no usable state; fall back to an all-white grid
    // (answered, but 0 points — a valid puzzle should not reach this).
    return allWhite();
  }
  // NEED_SAT: run Kissat on the CNF, within the remaining global budget.
  const budget = Math.min(SAT_TICKS, satTicksLeft);
  if (budget <= 0) return allWhite(); // global budget spent: answer blank
  sat.begin(first.nvars);
  for (let i = 0; i < first.lits.length; i++) sat.literal(first.lits[i]);
  const res = sat.run(budget);
  satTicksLeft -= sat.ticks_used();
  if (res === 10) {
    const g = Int8Array.from(first.grid);
    for (let r = 0; r < p.H; r++)
      for (let c = 0; c < p.W; c++) {
        const i = r * p.W + c;
        if (g[i] === -1) g[i] = sat.model(i + 1) > 0 ? 1 : 0;
      }
    return gridToRows(g);
  }
  // SAT budget exhausted (res 0) or UNSAT (res 20, unexpected for a puzzle
  // that has a solution): fall back to an all-white grid.
  return allWhite();
}

// ---- main: answer i001..i010 ----
const ids: string[] = [];
for (let i = 1; i <= 10; i++) ids.push("i" + String(i).padStart(3, "0"));
for (const id of ids) {
  const text = fs.readFileSync(path.join(INPUT_DIR, id, "puzzle.txt"), "utf8");
  const p = parsePuzzle(text);
  const rows = solvePuzzle(p);
  const outDir = path.join(OUTPUT_DIR, id);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "solution.txt"), rows.join("\n") + "\n", "utf8");
}
