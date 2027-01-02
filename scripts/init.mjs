#!/usr/bin/env node
// Idempotent workspace initializer for Herald deployments.
// Creates config/profile.json, config/library/, extensions/, skills/, and skills/manifest.json
// from templates in deploy/ without ever overwriting existing user files.
import {chmodSync, constants, copyFileSync, existsSync, mkdirSync, realpathSync, statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseEnv} from 'node:util';

/** Resolves the repository/application root containing deploy/ templates, even through symlinks. */
export function resolveAppRoot(startDir = process.cwd()) {
 for (const base of [import.meta.dirname, startDir]) {
  let cur = resolve(base);
  while (true) {
   if (existsSync(resolve(cur, 'deploy/profile.example.json'))) return cur;
   const parent = dirname(cur);
   if (parent === cur) break;
   cur = parent;
  }
 }
 for (const base of [import.meta.dirname, startDir]) {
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

export function resolveInstanceTargets(appRoot, env = process.env) {
 let configPath = env.HERALD_CONFIG ? resolve(env.HERALD_CONFIG) : '';
 let dataDir = env.HERALD_DATA ? resolve(env.HERALD_DATA) : '';
 let skillsDir = env.HERALD_SKILLS ? resolve(env.HERALD_SKILLS) : '';
 const instanceScript = join(appRoot, 'deploy', 'instance.mjs');
 const installed = env.HERALD_APP_DIR || env.HERALD_ETC_DIR || env.HERALD_INSTANCE;
 if ((!dataDir || installed && (!configPath || !skillsDir)) && existsSync(instanceScript)) {
  const out = execFileSync(process.execPath, [instanceScript], {env, encoding: 'utf8'});
  const parsed = parseEnv(out);
  if (!dataDir && parsed.HERALD_DATA) dataDir = resolve(parsed.HERALD_DATA);
  if (!configPath && parsed.HERALD_CONFIG) configPath = resolve(parsed.HERALD_CONFIG);
  if (!skillsDir && parsed.HERALD_SKILLS) skillsDir = resolve(parsed.HERALD_SKILLS);
 }
 if (!dataDir) dataDir = resolve(process.cwd());
 if (!configPath) configPath = join(dataDir, 'config', 'profile.json');
 const configDir = dirname(configPath);
 if (!skillsDir) skillsDir = join(dataDir, 'skills');
 return {
  target: dataDir,
  profilePath: configPath,
  libraryDir: join(configDir, 'library'),
  extensionsDir: join(dataDir, 'extensions'),
  skillsDir,
  skillsManifestPath: join(skillsDir, 'manifest.json'),
 };
}

// Only the catalog itself is bind-mounted for non-root workers. Keep newly created
// parents private and respect permissions on existing directories.
export function ensureSkillsDir(dir) {
 mkdirSync(dirname(dir), {recursive: true, mode: 0o700});
 if (mkdirSync(dir, {recursive: true, mode: 0o755})) chmodSync(dir, 0o755);
}

function resolveTargets(opts = {}) {
 if (opts.instance && opts.dir) throw new Error('Choose --instance or --dir, not both');
 const appRoot = resolve(opts.appRoot || resolveAppRoot(opts.dir || process.cwd()));
 if (opts.instance) return {appRoot, ...resolveInstanceTargets(appRoot, opts.env || process.env)};
 const target = resolve(opts.dir || process.cwd());
 return {
  appRoot,
  target,
  profilePath: join(target, 'config', 'profile.json'),
  libraryDir: join(target, 'config', 'library'),
  extensionsDir: join(target, 'extensions'),
  skillsDir: join(target, 'skills'),
  skillsManifestPath: join(target, 'skills', 'manifest.json'),
 };
}

function pickTemplate(appRoot, primary, fallback) {
 const first = join(appRoot, primary);
 if (existsSync(first)) return first;
 const second = fallback ? join(appRoot, fallback) : '';
 if (second && existsSync(second)) return second;
 throw new Error(`Template not found: ${first}`);
}

/**
 * Idempotently initializes a Herald workspace directory.
 * Never overwrites existing user files.
 */
export function initWorkspace(opts = {}) {
 const dryRun = !!opts.dryRun;
 const paths = resolveTargets(opts);
 const profileTemplate = pickTemplate(paths.appRoot, 'deploy/profile.example.json', 'config/profile.example.json');
 const skillsManifestTemplate = pickTemplate(paths.appRoot, 'deploy/skills-manifest.example.json');

 const created = [];
 const existing = [];

 const ensureDir = (dir) => {
  if (existsSync(dir)) {
   if (!statSync(dir).isDirectory()) throw new Error(`Expected a directory at ${dir}`);
   existing.push(dir);
   return;
  }
  if (!dryRun) {
   if (dir === paths.skillsDir) ensureSkillsDir(dir);
   else mkdirSync(dir, {recursive: true, mode: 0o700});
  }
  created.push(dir);
 };

 const ensureFile = (dest, src) => {
  if (existsSync(dest)) {
   if (!statSync(dest).isFile()) throw new Error(`Expected a file at ${dest}`);
   existing.push(dest);
   return;
  }
  if (!dryRun) {
   mkdirSync(dirname(dest), {recursive: true, mode: 0o700});
   copyFileSync(src, dest, constants.COPYFILE_EXCL);
  }
  created.push(dest);
 };

 ensureFile(paths.profilePath, profileTemplate);
 ensureDir(paths.libraryDir);
 ensureDir(paths.extensionsDir);
 ensureDir(paths.skillsDir);
 ensureFile(paths.skillsManifestPath, skillsManifestTemplate);

 return {dryRun, target: paths.target, paths, created, existing};
}

export function parseArgs(argv = process.argv.slice(2)) {
 const opts = {dir: '', instance: false, dryRun: false, help: false};
 for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
   opts.help = true;
  } else if (arg === '--instance') {
   opts.instance = true;
  } else if (arg === '--dry-run') {
   opts.dryRun = true;
  } else if (arg === '--dir') {
   const next = argv[++i];
   if (!next || next.startsWith('-')) throw new Error('--dir requires a path');
   opts.dir = next;
  } else if (arg.startsWith('--dir=')) {
   opts.dir = arg.slice('--dir='.length);
   if (!opts.dir) throw new Error('--dir requires a path');
  } else {
   throw new Error(`Unknown option: ${arg}`);
  }
 }
 return opts;
}

const HELP_TEXT = `Usage: node scripts/init.mjs [options]

Initialize a Herald workspace (idempotent; never overwrites existing files).

Options:
  --dir <path>   Target workspace root (defaults to current working directory)
  --instance     Use the configured instance paths instead of --dir
  --dry-run      Show what would be created without writing to disk
  -h, --help     Show this help message
`;

function displayPath(target, fullPath) {
 const rel = relative(target, fullPath);
 return rel && !rel.startsWith('..') ? rel : fullPath;
}

export function formatSummary(result) {
 const {dryRun, target, paths, created, existing} = result;
 const lines = [dryRun ? `Herald workspace init (dry run): ${target}` : `Herald workspace initialized: ${target}`];
 if (created.length) {
  lines.push(dryRun ? 'Would create:' : 'Created:');
  for (const p of created) lines.push(`  + ${displayPath(target, p)}`);
 }
 if (existing.length) {
  lines.push('Already present (preserved):');
  for (const p of existing) lines.push(`  = ${displayPath(target, p)}`);
 }
 const profileLabel = displayPath(target, paths.profilePath);
 lines.push('');
 if (dryRun) return lines.join('\n').trimEnd();
 lines.push(`Edit ${profileLabel} and review deploy/.env.example for optional overrides.`);
 if (target !== paths.appRoot) {
  lines.push(`Use HERALD_DATA=${target} and HERALD_CONFIG=${paths.profilePath} when building and starting the service.`);
 }
 lines.push('Build the dashboard with pnpm build. For a local preview, run VITE_MOCK=1 pnpm dev.');
 lines.push('For the worker image, networks, master key and service setup, follow docs/en/getting-started.md.');
 return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
 try {
  const opts = parseArgs(argv);
  if (opts.help) {
   console.log(HELP_TEXT.trimEnd());
   return null;
  }
  const result = initWorkspace(opts);
  console.log(formatSummary(result));
  return result;
 } catch (err) {
  console.error(`init: ${err.message}`);
  console.error('Run with --help for usage.');
  process.exitCode = 1;
  return null;
 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
 runCli();
}
