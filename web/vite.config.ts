import {modules} from '../core/modules.ts';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { bundledDirs, channelDirs, externalDirs, harnessDirs, webEntry } from '../core/extension-paths.ts';
import { defineConfig, type Plugin } from 'vite';

const repoRoot = resolve(import.meta.dirname, '..');
const VIRTUAL_ID = 'virtual:herald-plugins';
const RESOLVED_ID = '\0' + VIRTUAL_ID;

function scanDirEntries(base: string): [string, string][] {
  if (!existsSync(base)) return [];
  const entries: [string, string][] = [];
  for (const d of readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory() || /^[._]/.test(d.name)) continue;
    const file = webEntry(join(base, d.name));
    if (file) entries.push([d.name, file]);
  }
  return entries;
}

function webEntries(raw: string | undefined, manifest: Parameters<typeof externalDirs>[1]): [string,string][] {
  return externalDirs(raw,manifest).flatMap(dir => {
    const file = webEntry(dir);
    return file ? [[basename(dir), file] as [string,string]] : [];
  });
}

function scanExternalDirs(raw: string): [string, string][] {
  const dirs = raw.split(/[,:]/).map(s => s.trim()).filter(Boolean).map(d => resolve(d));
  const out: [string, string][] = [];
  for (const dir of dirs) {
    const direct = join(dir, 'web', 'index.tsx');
    if (existsSync(direct)) {
      out.push([basename(dir), direct]);
    } else {
      out.push(...scanDirEntries(dir));
    }
  }
  return out;
}

function dedupe(pairs: [string, string][]): [string, string][] {
  const map = new Map<string, string>();
  for (const [name, file] of pairs) if (!map.has(name)) map.set(name, file);
  return [...map.entries()];
}

function heraldPlugins(): Plugin {
  return {
    name: 'herald-plugins',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;
      const dataDir = process.env.HERALD_DATA || process.env.HERALD_DATA || '';
      const localExtDir = resolve(repoRoot, 'extensions');
      const dataExtDir = dataDir ? resolve(dataDir, 'extensions') : '';
      const extPairs = dedupe([
        ...webEntries(process.env.HERALD_EXTENSIONS,'extension.json'),
        ...scanExternalDirs(process.env.HERALD_PLUGIN_DIRS || ''),
        ...scanDirEntries(localExtDir),
        ...(dataExtDir && dataExtDir !== localExtDir ? scanDirEntries(dataExtDir) : []),
      ]).filter(([id]) => !modules.extensions || modules.extensions.includes(id));
      const harnessPairs = dedupe(
        harnessDirs(bundledDirs('harness')).flatMap(dir => {
          const file = webEntry(dir);
          return file ? [[basename(dir), file] as [string, string]] : [];
        }),
      );
      const channelPairs = dedupe(
        channelDirs(bundledDirs('channel')).flatMap(dir => {
          const file = webEntry(dir);
          return file ? [[basename(dir), file] as [string, string]] : [];
        }),
      );
      const lines: string[] = [];
      const extItems: string[] = [];
      extPairs.forEach(([name, file], i) => {
        const ident = `__ext_${i}`;
        lines.push(`import * as ${ident} from ${JSON.stringify(file)};`);
        extItems.push(`[${JSON.stringify(name)}, ${ident}.default || ${ident}]`);
      });
      const harnessItems: string[] = [];
      harnessPairs.forEach(([name, file], i) => {
        const ident = `__hrn_${i}`;
        lines.push(`import * as ${ident} from ${JSON.stringify(file)};`);
        harnessItems.push(`[${JSON.stringify(name)}, ${ident}.default || ${ident}]`);
      });
      const channelItems: string[] = [];
      channelPairs.forEach(([name, file], i) => {
        const ident = `__chn_${i}`;
        lines.push(`import * as ${ident} from ${JSON.stringify(file)};`);
        channelItems.push(`[${JSON.stringify(name)}, ${ident}.default || ${ident}]`);
      });
      lines.push(`export const extensions = [${extItems.join(', ')}];`);
      lines.push(`export const harnesses = [${harnessItems.join(', ')}];`);
      lines.push(`export const channels = [${channelItems.join(', ')}];`);
      return lines.join('\n');
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [heraldPlugins()],
  server: {
    fs: {
      allow: [repoRoot],
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@herald/sdk/web': resolve(repoRoot, 'web/sdk.ts'),
      '@herald/web-sdk': resolve(repoRoot, 'web/sdk.ts'),
    },
  },
  build: {
    outDir: resolve(repoRoot, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      onwarn(warning, warn) {
        // lucide-react ships "use client" directives, which are meaningless in this SPA.
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return;
        warn(warning);
      },
    },
  },
});
