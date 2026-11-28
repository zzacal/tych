// Shared by the benchmark runners (store.mjs, run.mjs, compare.mjs): result file format, machine/commit metadata,
// statistics and table printing. Every suite writes bench-results/<label>/<suite>.json:
//   { meta: { suite, label, date, commit, dirty, cpu, cores, ... }, metrics: [{ id, value, unit, min?, max? }] }
// `value` is the median of the repeated runs; min/max are the fastest/slowest run (the noise band compare.mjs uses).
// Every metric is lower-is-better.
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const RESULTS = join(ROOT, 'bench-results');

/** `--key value` / `--flag` / positionals → { _: [...], key: value | true }. */
export function parseArgs(argv, booleans = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [k, inline] = a.slice(2).split('=', 2);
    if (inline !== undefined) out[k] = inline;
    else if (booleans.includes(k) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) out[k] = true;
    else out[k] = argv[++i];
  }
  return out;
}

const git = (cmd) => { try { return execSync(`git ${cmd}`, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };

export function baseMeta(suite, label, extra = {}) {
  return {
    suite, label, date: new Date().toISOString(),
    commit: git('rev-parse --short HEAD'), dirty: git('status --porcelain') !== '',
    cpu: os.cpus()[0]?.model?.trim() ?? '', cores: os.cpus().length, platform: `${os.platform()} ${os.release()}`,
    node: process.version, ...extra,
  };
}

export function writeResult(suite, label, meta, metrics, fileName = `${suite}.json`) {
  const dir = join(RESULTS, label);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  writeFileSync(file, JSON.stringify({ meta, metrics }, null, 1) + '\n');
  return file;
}

export const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };

/** Runs of the same metric → one entry (median, with the min/max of the runs as the noise band). */
export function aggregate(runs) {
  const by = new Map();
  for (const m of runs) {
    if (typeof m.value !== 'number' || !Number.isFinite(m.value)) continue;
    if (!by.has(m.id)) by.set(m.id, { id: m.id, unit: m.unit, values: [] });
    by.get(m.id).values.push(m.value);
  }
  return [...by.values()].map(({ id, unit, values }) => ({
    id, value: round(median(values)), unit, min: round(Math.min(...values)), max: round(Math.max(...values)), runs: values.length,
  }));
}

export const round = (v) => (Math.abs(v) >= 100 ? Math.round(v * 10) / 10 : Math.abs(v) >= 1 ? Math.round(v * 100) / 100 : Math.round(v * 10000) / 10000);
export const fmt = (v, unit = '') => (v === undefined || Number.isNaN(v) ? '-' : `${round(v)}${unit ? ' ' + unit : ''}`);

export function table(rows, head) {
  const all = [head, ...rows].map(r => r.map(String));
  const w = head.map((_, i) => Math.max(...all.map(r => r[i].length)));
  const line = (r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  ');
  return [line(all[0]), w.map(n => '-'.repeat(n)).join('  '), ...all.slice(1).map(line)].join('\n');
}

export function printMetrics(metrics) {
  console.log(table(metrics.map(m => [m.id, fmt(m.value, m.unit), m.min !== undefined && m.min !== m.max ? `${fmt(m.min)} .. ${fmt(m.max)}` : '']), ['metric', 'value', 'runs min .. max']));
}

/**
 * One benchmark run at a time: two runs share the CPU and would distort each other's timings. The lock is a pid file;
 * a lock left by a run that no longer exists is taken over. Returns the release function.
 */
export function acquireLock() {
  mkdirSync(RESULTS, { recursive: true });
  const file = join(RESULTS, '.lock');
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8'));
    let alive = false;
    try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (e) { alive = e.code === 'EPERM'; }
    if (alive && pid !== process.pid) throw new Error(`another benchmark run is in progress (process ${pid}); wait for it or delete ${file}`);
  }
  writeFileSync(file, String(process.pid));
  return () => { try { if (Number(readFileSync(file, 'utf8')) === process.pid) rmSync(file); } catch { /* already gone */ } };
}

// ---------------------------------------------------------------- performance-core pinning
// Hybrid CPUs (Intel 12th gen+, performance + efficiency cores): Windows moves a process whose window is not the
// foreground window to the efficiency cores after a few seconds, where the same code runs about half as fast. Whether
// that happens depends on what the user has focused, so an unpinned benchmark can differ 2x between two runs of
// identical code. The runners therefore restrict themselves - and everything they start, since affinity is inherited -
// to the performance cores. Measured here: unpinned drag 32 ms/frame, pinned to P-cores 17 ms, pinned to E-cores 32 ms.
function powershell(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
const CPU_SETS = `
$src = @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class TychCpuSets {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetSystemCpuSetInformation(IntPtr info, int len, out int ret, IntPtr process, int flags);
  public static string Classes() {
    int len; GetSystemCpuSetInformation(IntPtr.Zero, 0, out len, IntPtr.Zero, 0);
    if (len <= 0) return "";
    IntPtr buf = Marshal.AllocHGlobal(len);
    try {
      if (!GetSystemCpuSetInformation(buf, len, out len, IntPtr.Zero, 0)) return "";
      var sb = new StringBuilder();
      for (int off = 0; off < len; ) {
        int size = Marshal.ReadInt32(buf, off);
        if (size <= 0) break;
        // SYSTEM_CPU_SET_INFORMATION.CpuSet: Group @12, LogicalProcessorIndex @14, EfficiencyClass @18
        sb.Append(Marshal.ReadInt16(buf, off + 12)).Append(':').Append(Marshal.ReadByte(buf, off + 14)).Append(':').Append(Marshal.ReadByte(buf, off + 18)).Append(' ');
        off += size;
      }
      return sb.ToString();
    } finally { Marshal.FreeHGlobal(buf); }
  }
}
'@
Add-Type -TypeDefinition $src
[TychCpuSets]::Classes()
`;

/**
 * Affinity mask of the performance cores, or null when the CPU is not hybrid / this is not Windows / it cannot be
 * determined (then nothing is pinned and `calibrationMs` in the result is the only guard).
 */
export function performanceCores() {
  if (process.platform !== 'win32') return null;
  const cpus = (powershell(CPU_SETS) ?? '').split(/\s+/).filter(Boolean).map(s => s.split(':').map(Number)).filter(c => c[0] === 0 && c[1] < 63);
  let lps = [];
  if (cpus.length) {
    const top = Math.max(...cpus.map(c => c[2]));
    if (cpus.every(c => c[2] === top)) return null;          // one kind of core
    lps = cpus.filter(c => c[2] === top).map(c => c[1]);
  } else {
    // fallback: cores with two hardware threads are the performance cores, and they are enumerated first
    const n = powershell('(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum');
    const cores = Number(n), logical = os.cpus().length;
    if (!(cores > 0) || logical <= cores || logical >= 2 * cores) return null;
    lps = Array.from({ length: 2 * (logical - cores) }, (_, i) => i);
  }
  let mask = 0n;
  for (const lp of lps) mask |= 1n << BigInt(lp);
  return { mask: '0x' + mask.toString(16), logical: lps.length, total: os.cpus().length };
}

/** Restrict processes to an affinity mask (Windows). Returns how many were changed. */
export function pinPids(pids, mask) {
  if (process.platform !== 'win32' || !pids.length) return 0;
  const out = powershell(`$n = 0; foreach ($i in ${pids.join(',')}) { try { (Get-Process -Id $i -ErrorAction Stop).ProcessorAffinity = ${mask}; $n++ } catch {} }; $n`);
  return Number(out) || 0;
}

/**
 * Pin this process (and so every process it starts afterwards) to the performance cores.
 * Returns what goes into `meta.pinned`: { mask, logical, total } or null when nothing was pinned.
 */
export function pinSelf(args = {}) {
  if (args['no-pin']) return null;
  const pc = args.affinity ? { mask: String(args.affinity), logical: null, total: os.cpus().length } : performanceCores();
  if (!pc) return null;
  return pinPids([process.pid], pc.mask) ? pc : null;
}
