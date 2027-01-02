// Static AST value-import cycle analyzer for core/ (distinguishes type-only imports from runtime value imports).
import {existsSync, globSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, posix, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseSync} from 'vite';

/** Resolves the repository root even when scripts/ is invoked via a symlink. */
export function resolveRepoRoot(startDir = process.cwd()) {
 for (const base of [startDir, import.meta.dirname]) {
  let cur = resolve(base);
  while (true) {
   if (existsSync(resolve(cur, 'core/main.ts'))) return cur;
   const parent = dirname(cur);
   if (parent === cur) break;
   cur = parent;
  }
 }
 return resolve(startDir);
}

function isValueImport(node) {
 if (node.importKind === 'type') return false;
 if (node.specifiers && node.specifiers.length > 0) {
  return node.specifiers.some(s => s.importKind !== 'type');
 }
 return true;
}

function isValueExport(node) {
 if (node.exportKind === 'type') return false;
 if (node.type === 'ExportNamedDeclaration' && node.specifiers && node.specifiers.length > 0) {
  return node.specifiers.some(s => s.exportKind !== 'type');
 }
 return true;
}

/** Builds a sorted adjacency list of static runtime value imports across core/. */
export function buildCoreImportGraph(rootDir = resolveRepoRoot()) {
 const files = globSync('core/**/*.{ts,mts,mjs,js}', {cwd: rootDir})
  .map(f => f.replaceAll('\\', '/'))
  .sort();
 const fileSet = new Set(files);
 const graph = new Map();

 for (const file of files) {
  const source = readFileSync(resolve(rootDir, file), 'utf8');
  const ast = parseSync(file, source);
  const deps = new Set();
  for (const node of ast.program.body) {
   if (node.type === 'ImportDeclaration' && isValueImport(node) && node.source?.value) {
    const spec = node.source.value;
    if (spec.startsWith('.')) {
     const target = posix.normalize(posix.join(posix.dirname(file), spec));
     if (fileSet.has(target)) deps.add(target);
    }
   } else if (
    (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
    node.source?.value &&
    isValueExport(node)
   ) {
    const spec = node.source.value;
    if (spec.startsWith('.')) {
     const target = posix.normalize(posix.join(posix.dirname(file), spec));
     if (fileSet.has(target)) deps.add(target);
    }
   }
  }
  graph.set(file, [...deps].sort());
 }
 return graph;
}

/** Finds all cyclic Strongly Connected Components via Tarjan's algorithm. */
export function findStronglyConnectedComponents(graph) {
 let idx = 0;
 const index = new Map();
 const low = new Map();
 const onStack = new Set();
 const stack = [];
 const sccs = [];

 function strongConnect(v) {
  index.set(v, idx);
  low.set(v, idx);
  idx++;
  stack.push(v);
  onStack.add(v);

  for (const w of graph.get(v) || []) {
   if (!index.has(w)) {
    strongConnect(w);
    low.set(v, Math.min(low.get(v), low.get(w)));
   } else if (onStack.has(w)) {
    low.set(v, Math.min(low.get(v), index.get(w)));
   }
  }

  if (low.get(v) === index.get(v)) {
   const comp = [];
   let w;
   do {
    w = stack.pop();
    onStack.delete(w);
    comp.push(w);
   } while (w !== v);
   if (comp.length > 1 || (graph.get(v) || []).includes(v)) {
    sccs.push(comp.sort());
   }
  }
 }

 for (const v of [...graph.keys()].sort()) {
  if (!index.has(v)) strongConnect(v);
 }
 return sccs.sort((a, b) => a.length - b.length || a[0].localeCompare(b[0]));
}

/** Finds deterministic DFS back-edge cycles in the static runtime value-import graph. */
export function findBackEdgeCycles(graph) {
 const visited = new Set();
 const inStack = new Set();
 const stack = [];
 const cycles = [];

 function dfs(u) {
  visited.add(u);
  inStack.add(u);
  stack.push(u);
  for (const v of graph.get(u) || []) {
   if (inStack.has(v)) {
    cycles.push([...stack.slice(stack.indexOf(v)), v]);
   } else if (!visited.has(v)) {
    dfs(v);
   }
  }
  stack.pop();
  inStack.delete(u);
 }

 for (const u of [...graph.keys()].sort()) {
  if (!visited.has(u)) dfs(u);
 }
 return cycles;
}

/** Counts elementary cycles inside a node subset using Johnson's algorithm (capped). */
export function countElementaryCycles(graph, subset, cap = 5000) {
 const nodes = [...subset].sort();
 const nodeIdx = new Map(nodes.map((n, i) => [n, i]));
 const sub = new Map(nodes.map(n => [n, (graph.get(n) || []).filter(w => nodeIdx.has(w))]));
 let count = 0;

 for (let s = 0; s < nodes.length && count < cap; s++) {
  const start = nodes[s];
  const blocked = new Set();
  const B = new Map();

  function unblock(u) {
   blocked.delete(u);
   const bu = B.get(u);
   if (bu) {
    for (const w of [...bu]) {
     bu.delete(w);
     if (blocked.has(w)) unblock(w);
    }
   }
  }

  function circuit(v) {
   if (count >= cap) return false;
   let found = false;
   blocked.add(v);
   for (const w of sub.get(v) || []) {
    if (nodeIdx.get(w) < s) continue;
    if (w === start) {
     count++;
     found = true;
    } else if (!blocked.has(w)) {
     if (circuit(w)) found = true;
    }
   }
   if (found) {
    unblock(v);
   } else {
    for (const w of sub.get(v) || []) {
     if (nodeIdx.get(w) < s) continue;
     if (!B.has(w)) B.set(w, new Set());
     B.get(w).add(v);
    }
   }
   return found;
  }

  circuit(start);
 }
 return count;
}

export function analyzeCoreCycles(rootDir = resolveRepoRoot()) {
 const graph = buildCoreImportGraph(rootDir);
 const sccs = findStronglyConnectedComponents(graph);
 const backEdgeCycles = findBackEdgeCycles(graph);
 const cyclicNodes = new Set(sccs.flat());

 return {
  fileCount: graph.size,
  graph,
  sccs,
  cyclicNodes,
  nodesInCycles: cyclicNodes.size,
  backEdgeCycles,
  isInCycle: file => cyclicNodes.has(file),
  cyclesInvolving: file => backEdgeCycles.filter(c => c.includes(file)),
 };
}

export function runCli(argv = process.argv) {
 const report = analyzeCoreCycles();
 if (argv.includes('--json')) {
  console.log(JSON.stringify({
   fileCount: report.fileCount,
   sccCount: report.sccs.length,
   sccSizes: report.sccs.map(s => s.length),
   nodesInCycles: report.nodesInCycles,
   backEdgeCycleCount: report.backEdgeCycles.length,
   sccs: report.sccs,
  }, null, 2));
 } else {
  console.log(`core/ static value-import graph: ${report.fileCount} files`);
  console.log(`Cyclic SCCs: ${report.sccs.length} (${report.nodesInCycles} nodes in cycles)`);
  for (const [i, scc] of report.sccs.entries()) {
   const elem = countElementaryCycles(report.graph, scc, 1000);
   console.log(`  SCC #${i + 1}: ${scc.length} nodes (${elem >= 1000 ? '1000+' : elem} elementary cycles)`);
  }
  console.log(`DFS back-edge cycles: ${report.backEdgeCycles.length}`);
  console.log(`Cycles involving core/db/events.ts: ${report.cyclesInvolving('core/db/events.ts').length}`);
 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
 runCli();
}
