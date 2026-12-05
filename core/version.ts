// The kernel's version and the `herald` field of a component's manifest (extension.json, channel.json, harness.json):
// the range of kernel versions the component was written for. Pure: no imports from the rest of the core, so tools
// outside the service (the devkit's checker) can use it too.
//
// Ranges, a small subset of npm's semver: comparators `>=1.2.3` `>1.2` `<=2` `<2.0.0` `=1.2.3`, `^1.2.3`, `~1.2.3`,
// x-ranges `1.2.x` `1.2` `1` `*`, a bare version `1.2.3` (exactly), several comparators separated by spaces (all must
// hold) and alternatives separated by `||`. Missing parts count as 0 in comparators; pre-release tags are ignored.
import {readFileSync} from 'node:fs';

/** This kernel's version: package.json "version". */
export const HERALD_VERSION: string = (() => {
 try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); } catch { return '0.0.0'; }
})();

type V = [number, number, number];
const cmp = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function parseVersion(v: string): V | null {
 const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
 return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** One comparator → a test, or null when it cannot be read. */
function comparator(c: string): ((v: V) => boolean) | null {
 const m = /^(>=|<=|>|<|=|\^|~)?\s*v?(\*|x|X|\d+)(?:\.(\*|x|X|\d+))?(?:\.(\*|x|X|\d+))?(?:-[0-9A-Za-z.-]+)?$/.exec(c);
 if (!m) return null;
 const op = m[1] || '';
 const parts = [m[2], m[3], m[4]];
 const wild = (p?: string) => p === undefined || /^[*xX]$/.test(p);
 const n = parts.findIndex(wild);               // how many parts are given (-1: all three)
 const given = n < 0 ? 3 : n;
 if (parts.slice(given).some(p => p !== undefined && !wild(p))) return null;   // 1.x.3
 const base: V = [0, 1, 2].map(i => i < given ? Number(parts[i]) : 0) as V;
 // The exclusive upper bound of "everything that starts with the given parts".
 const bump = (k: number): V => k === 0 ? [base[0] + 1, 0, 0] : k === 1 ? [base[0], base[1] + 1, 0] : [base[0], base[1], base[2] + 1];
 const range = (lo: V, hi: V | null) => (v: V) => cmp(v, lo) >= 0 && (!hi || cmp(v, hi) < 0);
 if (given === 0) return op === '<' || op === '>' ? () => false : () => true;   // *
 switch (op) {
  case '>=': return v => cmp(v, base) >= 0;
  case '>': return given === 3 ? v => cmp(v, base) > 0 : v => cmp(v, bump(given - 1)) >= 0;
  case '<': return v => cmp(v, base) < 0;
  case '<=': return given === 3 ? v => cmp(v, base) <= 0 : v => cmp(v, bump(given - 1)) < 0;
  case '^': {
   // The leftmost non-zero part may not change (^0.2.3 → <0.3.0, ^0.0.3 → <0.0.4, ^1.2 → <2.0.0, ^0 → <1.0.0).
   const k = base[0] > 0 || given === 1 ? 0 : base[1] > 0 || given === 2 ? 1 : 2;
   return range(base, bump(k));
  }
  case '~': return range(base, bump(given >= 2 ? 1 : 0));
  default: return given === 3 ? v => cmp(v, base) === 0 : range(base, bump(given - 1));   // = or bare: exact, or an x-range
 }
}

/** Whether `version` is in `range`; null when the range (or version) cannot be read. */
export function satisfies(version: string, range: string): boolean | null {
 const v = parseVersion(version);
 if (!v) return null;
 const sets = String(range).split('||').map(s => s.trim());
 let any = false;
 for (const set of sets) {
  // ">= 1.2" (a space after the operator) is one comparator.
  const tokens = set === '' ? ['*'] : set.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
  const tests = tokens.map(comparator);
  if (tests.some(t => !t)) return null;
  if (tests.every(t => t!(v))) any = true;
 }
 return any;
}

/** For a loader: throws when the component may not load; returns a warning to print, or ''. HERALD_ALLOW_INCOMPATIBLE=1
 *  loads incompatible components anyway, with a warning (for trying a component on a newer kernel). */
export function requireCompatible(manifest: any): string {
 const r = heraldRange(manifest);
 if (r.ok) return r.warn || '';
 if (process.env.HERALD_ALLOW_INCOMPATIBLE === '1') return `${r.error}（HERALD_ALLOW_INCOMPATIBLE=1，仍然加载）`;
 throw Object.assign(new Error(r.error), {expected: true});   // a plain refusal: no stack in the log
}

/** What a manifest's `herald` field says about this kernel: ok, missing (warn), incompatible or unreadable (refuse). */
export function heraldRange(manifest: any, version = HERALD_VERSION): {ok: boolean, warn?: string, error?: string} {
 const range = manifest?.herald;
 if (range === undefined || range === null || range === '') return {ok: true, warn: `没有写 herald（适配的内核版本范围），按兼容处理；当前内核 ${version}`};
 if (typeof range !== 'string') return {ok: false, error: 'herald 要是版本范围字符串，如 ">=0.6 <1"'};
 const r = satisfies(version, range);
 if (r === null) return {ok: false, error: `herald 版本范围无法解析：${range}`};
 if (!r) return {ok: false, error: `需要内核 ${range}，当前内核是 ${version}`};
 return {ok: true};
}
