// End-to-end local loopback tests for opt-in streaming read-only GitHub HTTPS git_remote helper path.
// Exercises the real git binary, real credential.helper pipe, real buildHelperScript, real gitRemoteTool lock queue,
// and real startGitHttpsProxy against a local Smart HTTP bare-repo server (no live credentials).
import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile, execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'herald-gitremote-https-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Helper'},
 mode: 'personal',
 github: {account: 'alice', orgs: ['acme'], orgSpaces: {acme: ['co-acme']}},
 extensions: [],
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
mkdirSync(join(process.env.HERALD_DATA, 'secrets'), {recursive: true, mode: 0o700});
mkdirSync(join(process.env.HERALD_DATA, 'spaces', 'private', 'workspace'), {recursive: true});

const {db, now} = await import('../core/store.ts');
const {
 isGitHttpsEnabled,
 gitHttpsPort,
 parseGitSmartPath,
 startGitHttpsProxy,
 buildHttpsGitConfig,
 sanitizeHttpsGitOutput,
} = await import('../core/tools/gitremote-https.ts');
const {
 gitRemoteTool,
 startGitForwarder,
 buildHelperScript,
 getGitHttpsProxyState,
 setGitHttpsProxyForTests,
 setGitHelperRunnerForTests,
 setGitHttpsTicketTtlForTests,
} = await import('../core/tools/gitremote.ts');

const FAKE_HOST_TOKEN = randomBytes(24).toString('hex');
const EXPECTED_UPSTREAM_AUTH = 'Basic ' + Buffer.from(`x-access-token:${FAKE_HOST_TOKEN}`).toString('base64');

function pktLine(str) {
 const len = (Buffer.byteLength(str) + 4).toString(16).padStart(4, '0');
 return Buffer.concat([Buffer.from(len), Buffer.from(str)]);
}

function createBareFixtureRepo(repoDir) {
 mkdirSync(repoDir, {recursive: true});
 execFileSync('git', ['init', '--bare', '-b', 'main', repoDir]);
 execFileSync('git',['-C',repoDir,'config','uploadpack.allowFilter','true']);
 execFileSync('git',['-C',repoDir,'config','uploadpack.allowAnySHA1InWant','true']);
 const seed = mkdtempSync(join(root, 'seed-'));
 execFileSync('git', ['init', '-b', 'main', seed]);
 execFileSync('git', ['-C', seed, 'config', 'user.email', 'test@example.com']);
 execFileSync('git', ['-C', seed, 'config', 'user.name', 'Tester']);
 writeFileSync(join(seed, 'README.md'), 'hello from fixture\n');
 mkdirSync(join(seed,'docs'));
 writeFileSync(join(seed,'docs','guide.md'),'scoped checkout');
 execFileSync('git', ['-C', seed, 'add', 'README.md','docs/guide.md']);
 execFileSync('git', ['-C', seed, 'commit', '-m', 'init']);
 execFileSync('git', ['-C', seed, 'push', repoDir, 'main']);
 rmSync(seed, {recursive: true, force: true});
}

function runGitUploadPack(repoDir, input, advertise = false) {
 return new Promise((resolve, reject) => {
  const args = ['upload-pack', '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), repoDir];
  const p = execFile('git', args, {encoding: 'buffer', maxBuffer: 16 * 1024 * 1024}, (err, stdout, stderr) => {
   if (err) reject(new Error(`upload-pack failed: ${stderr.toString()}`));
   else resolve(stdout);
  });
  // An advertisement process may exit without reading stdin. Its exit status
  // is authoritative for a peer closing the pipe after reading a complete RPC.
  p.stdin.on('error',err=>{if (err.code!=='EPIPE') reject(err);});
  p.stdin.end(input || undefined);
 });
}

const upstreamRequests = [];
let discarded401Closed = 0;
let slowStreamAborted = false;
let slowStreamAbortedResolve = null;
const LARGE_PACK_BYTES = 132 * 1024 * 1024; // > previous 128 MiB buffer limit
let upstreamServer;
let upstreamOrigin;
let proxy;
let publicRepoDir;
let privateRepoDir;
let otherRepoDir;

before(async () => {
 publicRepoDir = join(root, 'repos', 'alice', 'public-repo.git');
 privateRepoDir = join(root, 'repos', 'alice', 'private-repo.git');
 otherRepoDir = join(root, 'repos', 'alice', 'other-repo.git');
 createBareFixtureRepo(publicRepoDir);
 createBareFixtureRepo(privateRepoDir);
 createBareFixtureRepo(otherRepoDir);

 upstreamServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  upstreamRequests.push({
   method: req.method,
   path: url.pathname + url.search,
   authorization: req.headers.authorization || null,
  });

  if (url.pathname==='/alice/paused.git/info/refs') {
   held.resolve();
   return;
  }
  // Slow streaming fixture for client disconnect / cancellation tests
  if (url.pathname === '/alice/slow-stream.git/git-upload-pack' && req.method === 'POST') {
   req.resume();
   res.writeHead(200, {'content-type': 'application/x-git-upload-pack-result'});
   res.write(Buffer.alloc(16 * 1024, 0x61));
   const timer = setInterval(() => {
    if (!res.destroyed) res.write(Buffer.alloc(4096, 0x62));
   }, 50);
   res.once('close', () => {
    clearInterval(timer);
    if (!res.writableEnded) {
     slowStreamAborted = true;
     slowStreamAbortedResolve?.();
    }
   });
   return;
  }

  // Large streaming pack fixture (> 128 MiB) to prove true backpressure streaming without buffering
  if (url.pathname === '/alice/large-pack.git/git-upload-pack' && req.method === 'POST') {
   req.resume();
   res.writeHead(200, {'content-type': 'application/x-git-upload-pack-result'});
   const chunk = Buffer.alloc(256 * 1024, 0x50);
   let sent = 0;
   const pump = () => {
    while (sent < LARGE_PACK_BYTES && !res.destroyed) {
     const remaining = LARGE_PACK_BYTES - sent;
     const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
     sent += slice.length;
     if (!res.write(slice)) {
      res.once('drain', pump);
      return;
     }
    }
    if (!res.destroyed) res.end();
   };
   pump();
   return;
  }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);

  // Redirect fixtures
  if (url.pathname.startsWith('/alice/redirect-other.git/')) {
   res.writeHead(302, {location: `${upstreamOrigin}/alice/other-repo.git${url.pathname.slice('/alice/redirect-other.git'.length)}${url.search}`});
   res.end();
   return;
  }
  if (url.pathname.startsWith('/alice/redirect-evil.git/')) {
   res.writeHead(302, {location: `https://evil.example${url.pathname}${url.search}`});
   res.end();
   return;
  }
  if (url.pathname.startsWith('/ALICE/public-repo.git/')) {
   res.writeHead(301, {location: `/alice/public-repo.git${url.pathname.slice('/ALICE/public-repo.git'.length)}${url.search}`});
   res.end();
   return;
  }

  const repoMap = {
   '/alice/public-repo.git': {dir: publicRepoDir, isPrivate: false},
   '/alice/private-repo.git': {dir: privateRepoDir, isPrivate: true},
   '/alice/other-repo.git': {dir: otherRepoDir, isPrivate: true},
  };
  const entry = Object.entries(repoMap).find(([prefix]) => url.pathname.startsWith(prefix + '/'));
  if (!entry) {
   res.writeHead(404);
   res.end('not found');
   return;
  }
  const [prefix, meta] = entry;
  const sub = url.pathname.slice(prefix.length);
  const service = url.searchParams.get('service');
  if (meta.isPrivate && req.headers.authorization !== EXPECTED_UPSTREAM_AUTH) {
   res.once('close', () => { discarded401Closed++; });
   res.writeHead(401, {'www-authenticate': 'Basic realm="fixture-github"'});
   res.end('authentication required');
   return;
  }

  if (req.method === 'GET' && sub === '/info/refs' && service === 'git-upload-pack') {
   const advertised = await runGitUploadPack(meta.dir, null, true);
   res.writeHead(200, {'content-type': 'application/x-git-upload-pack-advertisement'});
   res.end(Buffer.concat([pktLine('# service=git-upload-pack\n'), Buffer.from('0000'), advertised]));
   return;
  }
  if (req.method === 'POST' && sub === '/git-upload-pack') {
   const out = await runGitUploadPack(meta.dir, body, false);
   res.writeHead(200, {'content-type': 'application/x-git-upload-pack-result'});
   res.end(out);
   return;
  }
  res.writeHead(404);
  res.end('unsupported');
 });

 await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
 upstreamOrigin = `http://127.0.0.1:${upstreamServer.address().port}`;
 proxy = await startGitHttpsProxy({host: '127.0.0.1', port: 0, upstreamBase: upstreamOrigin});
});

after(async () => {
 setGitHelperRunnerForTests(null);
 setGitHttpsTicketTtlForTests(null);
 setGitHttpsProxyForTests(null, null);
 if (proxy) await proxy.close();
 if (upstreamServer) await new Promise(r => upstreamServer.close(r));
 db.close();
 rmSync(root, {recursive: true, force: true});
});

function runHelperFixture({action, repo, dest, ref = '', paths = '', cmd, jobToken, tmpDir, targetProxy = proxy}) {
 const proxyOrigin = `http://${targetProxy.host}:${targetProxy.port}`;
 const url = `${proxyOrigin}/${repo}.git`;
 const credFile = join(tmpDir, 'cred');
 const forced = buildHttpsGitConfig(credFile);
 const env = {
  PATH: process.env.PATH,
  HOME: tmpDir,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  GIT_CONFIG_COUNT: String(forced.length),
  ...Object.fromEntries(forced.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
  ACTION: action,
  URL: url,
  REPO: repo,
  DEST: dest || '',
  REF: ref,
  PATHS: paths,
 };
 const allEnvValues = Object.values(env).join('\n');
 assert.ok(!allEnvValues.includes(FAKE_HOST_TOKEN), 'real GitHub token must never appear in helper env');
 assert.ok(!allEnvValues.includes(jobToken), 'job ticket must never appear in helper env');
 const fullArgs = cmd.map(a => a.replace('__URL__', url));
 assert.ok(!fullArgs.join(' ').includes(FAKE_HOST_TOKEN), 'real GitHub token must never appear in git argv');
 assert.ok(!fullArgs.join(' ').includes(jobToken), 'job ticket must never appear in git argv');

 const script = buildHelperScript('https', tmpDir);
 return new Promise(resolve => {
  const p = execFile('sh', ['-c', script, 'sh', '', ...fullArgs], {env, maxBuffer: 8 * 1024 * 1024}, (err, stdout, stderr) => {
   resolve({
    code: err ? (err.code ?? 1) : 0,
    out: sanitizeHttpsGitOutput(`${stdout}${stderr ? '\n' + stderr : ''}`, proxyOrigin, [jobToken, FAKE_HOST_TOKEN]),
   });
  });
  p.stdin.on('error',()=>p.kill());
  p.stdin.end(jobToken);
 });
}

test('SSH-only operation and read-only scope: HTTPS is opt-in, push remains on existing SSH path, and receive-pack is rejected', async () => {
 const prev = process.env.HERALD_GIT_HTTPS;
 delete process.env.HERALD_GIT_HTTPS;
 try {
  assert.equal(isGitHttpsEnabled({}, {github: {}}), false);
  assert.equal(isGitHttpsEnabled({HERALD_GIT_HTTPS: '1'}, {github: {}}), true);
  assert.equal(isGitHttpsEnabled({HERALD_GIT_HTTPS: '0'}, {github: {https: true}}), false);
  assert.equal(isGitHttpsEnabled({}, {github: {https: true}}), true);

  setGitHttpsProxyForTests(null, null);
  await startGitForwarder({skipSsh: true});
  assert.equal(getGitHttpsProxyState().running, false);

  const w = {
   space_id: 'private',
   task_id: 't-ssh-only',
   task: {id: 't-ssh-only', space_id: 'private', mode: 'work', approved: now(), origin: JSON.stringify({isOwner: true})},
  };
  await assert.rejects(
   () => gitRemoteTool(w, {host: 'github', action: 'ls-remote', repo: 'alice/public-repo'}),
   err => err.statusCode === 409 && /SSH 密钥未配置/.test(err.message),
  );

  // Even with HTTPS enabled, push stays on the existing SSH path (409 without SSH key) and proxy rejects receive-pack unconditionally.
  process.env.HERALD_GIT_HTTPS = '1';
  setGitHttpsProxyForTests(proxy, null);
  await assert.rejects(
   () => gitRemoteTool(w, {host: 'github', action: 'push', repo: 'alice/private-repo', ref: 'feat/x'}),
   err => err.statusCode === 409 && /SSH 密钥未配置/.test(err.message),
  );
  assert.equal(parseGitSmartPath('GET', '/alice/repo.git/info/refs?service=git-receive-pack'), null);
  assert.equal(parseGitSmartPath('POST', '/alice/repo.git/git-receive-pack'), null);
  const roLease = proxy.registerJob({repo: 'alice/private-repo', canUseAuth: true, githubToken: FAKE_HOST_TOKEN, ttlMs: 30_000});
  try {
   const roAuth = 'Basic ' + Buffer.from(`x-herald-job:${roLease.jobToken}`).toString('base64');
   const base = `http://${proxy.host}:${proxy.port}`;
   const rInfo = await fetch(`${base}/alice/private-repo.git/info/refs?service=git-receive-pack`, {headers: {authorization: roAuth}});
   assert.equal(rInfo.status, 403);
   const rPost = await fetch(`${base}/alice/private-repo.git/git-receive-pack`, {method: 'POST', headers: {authorization: roAuth}, body: '0000'});
   assert.equal(rPost.status, 403);
  } finally {
   roLease.release();
  }
 } finally {
  if (prev === undefined) delete process.env.HERALD_GIT_HTTPS;
  else process.env.HERALD_GIT_HTTPS = prev;
  setGitHttpsProxyForTests(null, null);
 }
});

test('listener startup failure is reported explicitly in both locales', async () => {
 const blocker = http.createServer();
 await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
 const busyPort = blocker.address().port;
 const prev = process.env.HERALD_GIT_HTTPS;
 process.env.HERALD_GIT_HTTPS = '1';
 const errors = [];
 try {
  await assert.rejects(
   () => startGitHttpsProxy({host: '127.0.0.1', port: busyPort, upstreamBase: upstreamOrigin, onError: e => errors.push(e)}),
   err => err.code === 'EADDRINUSE',
  );
  assert.equal(errors.length, 1);

  await assert.rejects(
   () => startGitForwarder({skipSsh: true, httpsHost: '127.0.0.1', httpsPort: busyPort, httpsUpstreamBase: upstreamOrigin}),
   err => err.code === 'EADDRINUSE',
  );
  assert.equal(getGitHttpsProxyState().running, false);
  assert.match(String(getGitHttpsProxyState().error), /failed to start|启动失败/);
 } finally {
  if (prev === undefined) delete process.env.HERALD_GIT_HTTPS;
  else process.env.HERALD_GIT_HTTPS = prev;
  await new Promise(resolve => blocker.close(resolve));
 }
});

test('anonymous public reads stay anonymous and scrub persistent .git/config', async () => {
 upstreamRequests.length = 0;
 const lease = proxy.registerJob({
  repo: 'alice/public-repo',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  ttlMs: 30_000,
 });
 const work = mkdtempSync(join(root, 'work-pub-'));
 const cloneDir = join(work, 'repo');
 try {
  const r = await runHelperFixture({
   action: 'clone',
   repo: 'alice/public-repo',
   dest: cloneDir,
   cmd: ['clone', '--', '__URL__', cloneDir],
   jobToken: lease.jobToken,
   tmpDir: join(work, 'tmp'),
  });
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(cloneDir, 'README.md'), 'utf8'), 'hello from fixture\n');
  assert.ok(upstreamRequests.length >= 2);
  for (const req of upstreamRequests) {
   assert.equal(req.authorization, null, `public read ${req.path} must stay anonymous`);
  }
  const cfg = readFileSync(join(cloneDir, '.git', 'config'), 'utf8');
  assert.ok(!cfg.includes(FAKE_HOST_TOKEN));
  assert.ok(!cfg.includes(lease.jobToken));
  assert.ok(!cfg.includes(`127.0.0.1:${proxy.port}`));
  assert.ok(cfg.includes('https://github.com/alice/public-repo.git'));
 } finally {
  lease.release();
  rmSync(work, {recursive: true, force: true});
 }
 assert.equal(proxy.activeJobCount(), 0);
});

test('private read cleans up discarded 401, blocks cross-repo/redirect/non-owner attacks, and revokes ticket on release', async () => {
 upstreamRequests.length = 0;
 const before401 = discarded401Closed;
 const work = mkdtempSync(join(root, 'work-priv-'));
 const cloneDir = join(work, 'repo');

 const readLease = proxy.registerJob({
  repo: 'alice/private-repo',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  ttlMs: 30_000,
 });
 try {
  const cloned = await runHelperFixture({
   action: 'clone',
   repo: 'alice/private-repo',
   dest: cloneDir,
   cmd: ['clone', '--', '__URL__', cloneDir],
   jobToken: readLease.jobToken,
   tmpDir: join(work, 'tmp1'),
  });
  assert.equal(cloned.code, 0, cloned.out);
  assert.equal(readFileSync(join(cloneDir, 'README.md'), 'utf8'), 'hello from fixture\n');
  assert.ok(upstreamRequests.some(r => r.authorization === null));
  assert.ok(upstreamRequests.some(r => r.authorization === EXPECTED_UPSTREAM_AUTH));
  assert.ok(discarded401Closed > before401, 'discarded anonymous 401 response must be closed before retry');

  // Local .git/config url.insteadOf trying to retarget another repository is blocked at proxy boundary.
  const proxyBase = `http://${proxy.host}:${proxy.port}`;
  execFileSync('git', ['-C', cloneDir, 'config', `url.${proxyBase}/alice/other-repo.git.insteadOf`, `${proxyBase}/alice/private-repo.git`]);
  const hijacked = await runHelperFixture({
   action: 'fetch',
   repo: 'alice/private-repo',
   dest: cloneDir,
   cmd: ['-C', cloneDir, 'fetch', '--', '__URL__', '+refs/heads/*:refs/remotes/origin/*'],
   jobToken: readLease.jobToken,
   tmpDir: join(work, 'tmp2'),
  });
  assert.notEqual(hijacked.code, 0);
 } finally {
  readLease.release();
 }

 // Released ticket is immediately rejected.
 const revokedRes = await fetch(`http://${proxy.host}:${proxy.port}/alice/private-repo.git/info/refs?service=git-upload-pack`, {
  headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${readLease.jobToken}`).toString('base64')},
 });
 assert.equal(revokedRes.status, 403);

 // Cross-repo and external-host redirects are refused without forwarding credentials.
 for (const redirRepo of ['alice/redirect-other', 'alice/redirect-evil']) {
  upstreamRequests.length = 0;
  const rLease = proxy.registerJob({repo: redirRepo, canUseAuth: true, githubToken: FAKE_HOST_TOKEN, ttlMs: 30_000});
  try {
   const resp = await fetch(`http://${proxy.host}:${proxy.port}/${redirRepo}.git/info/refs?service=git-upload-pack`, {
    headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${rLease.jobToken}`).toString('base64')},
   });
   assert.equal(resp.status, 403);
   assert.ok(!upstreamRequests.some(r => r.path.includes('other-repo')));
  } finally {
   rLease.release();
  }
 }

 // Same-repo canonical redirect stays anonymous for public repos.
 {
  upstreamRequests.length = 0;
  const sameLease = proxy.registerJob({repo: 'ALICE/public-repo', canUseAuth: true, githubToken: FAKE_HOST_TOKEN, ttlMs: 30_000});
  try {
   const resp = await fetch(`http://${proxy.host}:${proxy.port}/ALICE/public-repo.git/info/refs?service=git-upload-pack`, {
    headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${sameLease.jobToken}`).toString('base64')},
   });
   assert.equal(resp.status, 200);
   assert.ok(upstreamRequests.every(r => r.authorization === null));
  } finally {
   sameLease.release();
  }
 }

 // Non-owner job stays anonymous and cannot read private repo.
 upstreamRequests.length = 0;
 const anonLease = proxy.registerJob({repo: 'alice/private-repo', canUseAuth: false, githubToken: null, ttlMs: 30_000});
 try {
  const res = await runHelperFixture({
   action: 'ls-remote',
   repo: 'alice/private-repo',
   cmd: ['ls-remote', '--', '__URL__'],
   jobToken: anonLease.jobToken,
   tmpDir: join(work, 'tmp3'),
  });
  assert.notEqual(res.code, 0);
  assert.ok(upstreamRequests.every(r => r.authorization === null));
 } finally {
  anonLease.release();
  rmSync(work, {recursive: true, force: true});
 }

 assert.equal(parseGitSmartPath('GET', '/alice/../other.git/info/refs?service=git-upload-pack'), null);
 assert.equal(parseGitSmartPath('GET', '/alice%2fother/repo.git/info/refs?service=git-upload-pack'), null);
 assert.equal(parseGitSmartPath('DELETE', '/alice/repo.git/info/refs?service=git-upload-pack'), null);
 assert.equal(gitHttpsPort({}), 2224);
 assert.equal(gitHttpsPort({HERALD_GIT_HTTPS_PORT: '12224'}), 12224);
 assert.throws(() => gitHttpsPort({HERALD_GIT_HTTPS_PORT: '99999'}));
});

test('queued job waiting longer than initial ticket TTL gets a fresh post-lock ticket and rechecks authorization after lock', async t => {
 t.mock.timers.enable({apis:['Date'], now:Date.now()});
 const prev = process.env.HERALD_GIT_HTTPS;
 process.env.HERALD_GIT_HTTPS = '1';
 setGitHttpsProxyForTests(proxy, null);
 setGitHttpsTicketTtlForTests(30_000);
 writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});

 const runOrder = [];
 let runnerCalls = 0;

 const insertTask = (id, status, originObj) => {
  db.prepare(`INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
   VALUES(?,'private','queue-test','p',?,'work',?,?,?)`).run(id, status, JSON.stringify(originObj), now(), now());
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 };

 const t1 = insertTask('q-task-1', 'running', {isOwner: true});
 const t2 = insertTask('q-task-2', 'running', {isOwner: true});
 const t3 = insertTask('q-task-3', 'running', {isOwner: true});
 const t4 = insertTask('q-task-4', 'running', {isOwner: false, ownerApproved: true});

 setGitHelperRunnerForTests(async input => {
  runnerCalls++;
  const callNo = runnerCalls;
  runOrder.push(callNo);
  // Check the ticket immediately. Git process startup is timed separately.
  const response=await fetch(input.url+'/info/refs?service=git-upload-pack',{
   headers:{authorization:'Basic '+Buffer.from('x-herald-job:'+input.stdinPayload).toString('base64')},
   signal:AbortSignal.timeout(5000),
  });
  await response.arrayBuffer();
  const r={code:response.ok?0:1,out:String(response.status)};
  if (callNo === 1) {
   // Advance the ticket clock past expiry while q-task-2/3/4 are queued.
   // Real loopback I/O should not have to finish in a few milliseconds.
   // Meanwhile mutate q-task-3 -> cancelled and revoke ownerApproved on q-task-4 to verify post-lock re-authorization.
   t.mock.timers.tick(45_000);
   db.prepare("UPDATE tasks SET status='cancelled' WHERE id='q-task-3'").run();
   db.prepare("UPDATE tasks SET origin=? WHERE id='q-task-4'").run(JSON.stringify({isOwner: false}));
  }
  return r;
 });

 try {
  // All four target the exact same /workspace/repos/alice/private-repo lockKey.
  const p1 = gitRemoteTool({space_id: 'private', task_id: t1.id, task: t1}, {host: 'github', action: 'sync', repo: 'alice/private-repo'});
  const p2 = gitRemoteTool({space_id: 'private', task_id: t2.id, task: t2}, {host: 'github', action: 'sync', repo: 'alice/private-repo'});
  const p3 = gitRemoteTool({space_id: 'private', task_id: t3.id, task: t3}, {host: 'github', action: 'sync', repo: 'alice/private-repo'});
  const p4 = gitRemoteTool({space_id: 'private', task_id: t4.id, task: t4}, {host: 'github', action: 'sync', repo: 'alice/private-repo'});

  const [s1, s2, s3, s4] = await Promise.allSettled([p1, p2, p3, p4]);
  // t2 gets a new ticket after the lock, even when the previous ticket would be stale.
  assert.equal(s1.status, 'fulfilled', s1.status === 'rejected' ? String(s1.reason) : '');
  assert.equal(s1.value.exitCode, 0, s1.value.output);
  assert.equal(s2.status, 'fulfilled', s2.status === 'rejected' ? String(s2.reason) : '');
  assert.equal(s2.value.exitCode, 0, s2.value.output);

  // t3 was cancelled while waiting for the lock: must be rejected after lock acquisition without running helper.
  assert.equal(s3.status, 'rejected');
  assert.equal(s3.reason.statusCode, 409);

  // t4 had its ownerApproved flag revoked while queued: post-lock recheck drops auth so private clone fails anonymously.
  assert.equal(s4.status, 'fulfilled', s4.status === 'rejected' ? String(s4.reason) : '');
  assert.notEqual(s4.value.exitCode, 0, 'task whose authorization was revoked while queued must not receive host credentials');
  assert.deepEqual(runOrder, [1, 2, 3]);
  assert.equal(proxy.activeJobCount(), 0);
 } finally {
  if (prev === undefined) delete process.env.HERALD_GIT_HTTPS;
  else process.env.HERALD_GIT_HTTPS = prev;
  setGitHelperRunnerForTests(null);
  setGitHttpsTicketTtlForTests(null);
  setGitHttpsProxyForTests(null, null);

 }
});

test('interrupted response cancels upstream request, releases concurrency slot, and expiry aborts in-flight work', async () => {
 const boundedProxy = await startGitHttpsProxy({
  host: '127.0.0.1',
  port: 0,
  upstreamBase: upstreamOrigin,
  maxConcurrent: 1,
 });
 try {
  // Part A: Client disconnect cancels upstream stream and frees concurrency slot immediately.
  slowStreamAborted = false;
  const abortedPromise = new Promise(resolve => { slowStreamAbortedResolve = resolve; });
  const lease = boundedProxy.registerJob({
   repo: 'alice/slow-stream',
   canUseAuth: false,
   githubToken: null,
   ttlMs: 30_000,
  });
  const auth = 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64');

  await new Promise((resolve, reject) => {
   const req = http.request({
    host: boundedProxy.host,
    port: boundedProxy.port,
    path: '/alice/slow-stream.git/git-upload-pack',
    method: 'POST',
    headers: {authorization: auth, 'content-type': 'application/x-git-upload-pack-request'},
   }, async res => {
    try {
     assert.equal(res.statusCode, 200);
     res.once('data', async () => {
      try {
       assert.equal(boundedProxy.inFlightCount(), 1);
       // Second concurrent request must be rejected with 503 while slot is occupied.
       const busy = await fetch(`http://${boundedProxy.host}:${boundedProxy.port}/alice/slow-stream.git/info/refs?service=git-upload-pack`, {
        headers: {authorization: auth},
       });
       assert.equal(busy.status, 503);
       // Interrupt the client mid-stream.
       req.destroy();
       res.destroy();
       resolve();
      } catch (e) { reject(e); }
     });
    } catch (e) { reject(e); }
   });
   req.on('error', () => {});
   req.end('0000');
  });

  // Upstream must observe abort promptly and concurrency slot must return to 0.
  await Promise.race([
   abortedPromise,
   new Promise((_, rej) => setTimeout(() => rej(new Error('upstream was not cancelled on client disconnect')), 2000)),
  ]);
  assert.equal(slowStreamAborted, true);
  // Allow finally block to settle.
  for (let i = 0; i < 20 && boundedProxy.inFlightCount() > 0; i++) {
   await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(boundedProxy.inFlightCount(), 0);
  lease.release();

  // Slot is usable again for a subsequent request.
  const okLease = boundedProxy.registerJob({repo: 'alice/public-repo', canUseAuth: false, githubToken: null, ttlMs: 30_000});
  try {
   const okRes = await fetch(`http://${boundedProxy.host}:${boundedProxy.port}/alice/public-repo.git/info/refs?service=git-upload-pack`, {
    headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${okLease.jobToken}`).toString('base64')},
   });
   assert.equal(okRes.status, 200);
   await okRes.arrayBuffer();
  } finally {
   okLease.release();
  }

  // Part B: Ticket expiry aborts in-flight upstream stream immediately.
  slowStreamAborted = false;
  const expiryAbortedPromise = new Promise(resolve => { slowStreamAbortedResolve = resolve; });
  const shortLease = boundedProxy.registerJob({repo: 'alice/slow-stream', canUseAuth: false, githubToken: null, ttlMs: 180});
  const shortAuth = 'Basic ' + Buffer.from(`x-herald-job:${shortLease.jobToken}`).toString('base64');
  const req2 = http.request({
   host: boundedProxy.host,
   port: boundedProxy.port,
   path: '/alice/slow-stream.git/git-upload-pack',
   method: 'POST',
   headers: {authorization: shortAuth, 'content-type': 'application/x-git-upload-pack-request'},
  }, res => { res.resume(); res.on('error', () => {}); });
  req2.on('error', () => {});
  req2.end('0000');

  await Promise.race([
   expiryAbortedPromise,
   new Promise((_, rej) => setTimeout(() => rej(new Error('upstream was not aborted on ticket expiry')), 2000)),
  ]);
  assert.equal(slowStreamAborted, true);
  for (let i = 0; i < 20 && boundedProxy.inFlightCount() > 0; i++) {
   await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(boundedProxy.inFlightCount(), 0);
  req2.destroy();
 } finally {
  await boundedProxy.close();
 }
});

test('streams a pack larger than the previous 128 MiB buffer limit with backpressure', async () => {
 const lease = proxy.registerJob({
  repo: 'alice/large-pack',
  canUseAuth: false,
  githubToken: null,
  ttlMs: 30_000,
 });
 try {
  const auth = 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64');
  const totalBytes = await new Promise((resolve, reject) => {
   const req = http.request({
    host: proxy.host,
    port: proxy.port,
    path: '/alice/large-pack.git/git-upload-pack',
    method: 'POST',
    headers: {authorization: auth, 'content-type': 'application/x-git-upload-pack-request'},
   }, res => {
    if (res.statusCode !== 200) {
     reject(new Error(`unexpected status ${res.statusCode}`));
     return;
    }
    let received = 0;
    res.on('data', chunk => { received += chunk.length; });
    res.on('end', () => resolve(received));
    res.on('error', reject);
   });
   req.on('error', reject);
   req.end('0000');
  });
  assert.equal(totalBytes, LARGE_PACK_BYTES);
  assert.equal(proxy.inFlightCount(), 0);
 } finally {
  lease.release();
 }
});

const held=Promise.withResolvers();
test('releasing a job closes a client waiting for upstream headers',{timeout:5000},async()=>{
 const lease=proxy.registerJob({repo:'alice/paused',canUseAuth:false,githubToken:null,ttlMs:15000});
 const outcome=fetch(`http://${proxy.host}:${proxy.port}/alice/paused.git/info/refs?service=git-upload-pack`,{
  headers:{authorization:'Basic '+Buffer.from('x-herald-job:'+lease.jobToken).toString('base64')},
  signal:AbortSignal.timeout(4000),
 }).then(()=>null,err=>err);
 await held.promise;
 lease.release();
 assert.equal((await outcome)?.name,'TypeError');
});

test('both helper modes parse, and missing tasks cannot start jobs',async()=>{
 for (const mode of ['ssh','https']) execFileSync('sh',['-n','-c',buildHelperScript(mode)]);
 assert.equal(parseGitSmartPath('GET','//other/alice/project/info/refs?service=git-upload-pack'),null);
 const prev=process.env.HERALD_GIT_HTTPS;
 process.env.HERALD_GIT_HTTPS='1';
 setGitHttpsProxyForTests(proxy);
 try {
  await assert.rejects(gitRemoteTool({task_id:'missing',space_id:'private',task:{mode:'work'}},
    {host:'github',action:'ls-remote',repo:'alice/project'}),{statusCode:409});
  assert.equal(proxy.activeJobCount(),0);
 } finally {
  if(prev===undefined)delete process.env.HERALD_GIT_HTTPS;else process.env.HERALD_GIT_HTTPS=prev;
  setGitHttpsProxyForTests(null);
 }
});

test('sync honors the advertised branch and returns clone failures',async()=>{
 const work=mkdtempSync(join(root,'sync-'));
 const lease=proxy.registerJob({repo:'alice/public-repo',canUseAuth:false,githubToken:null,ttlMs:30000});
 const run=ref=>runHelperFixture({action:'sync',repo:'alice/public-repo',dest:join(work,'checkout'),ref,
   cmd:[],jobToken:lease.jobToken,tmpDir:join(work,'client')});
 try {
  assert.notEqual((await run('missing')).code,0);
  for (const ref of ['main','']) {
   const result=await run(ref);
   assert.equal(result.code,0,result.out);
   assert.equal(readFileSync(join(work,'checkout','README.md'),'utf8'),'hello from fixture\n');
  }
 } finally {lease.release();}
});

test('a filtered sparse clone can lazily fetch before restoring the canonical remote',async()=>{
 const work=mkdtempSync(join(root,'sparse-'));
 const lease=proxy.registerJob({repo:'alice/public-repo',canUseAuth:false,githubToken:null,ttlMs:30000});
 const dest=join(work,'checkout');
 try {
  const result=await runHelperFixture({action:'clone',repo:'alice/public-repo',dest,paths:'docs',
   cmd:['clone','--filter=blob:none','--no-checkout','--','__URL__',dest],jobToken:lease.jobToken,tmpDir:join(work,'client')});
  assert.equal(result.code,0,result.out);
  assert.equal(readFileSync(join(dest,'docs','guide.md'),'utf8'),'scoped checkout');
  const remote=execFileSync('git',['-C',dest,'remote','get-url','origin'],{encoding:'utf8'});
  assert.equal(remote.trim(),'https://github.com/alice/public-repo.git');
 } finally {lease.release();}
});

test('a stopped worker loses an active ticket before the next request',async()=>{
 const id='stopped-after-handshake';
 const prev=process.env.HERALD_GIT_HTTPS;
 process.env.HERALD_GIT_HTTPS='1';
 setGitHttpsProxyForTests(proxy);
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
  VALUES(?,'private','test','p','running','work','{"isOwner":true}',?,?)`).run(id,now(),now());
 setGitHelperRunnerForTests(async input=>{
  const options={headers:{authorization:'Basic '+Buffer.from('x-herald-job:'+input.stdinPayload).toString('base64')}};
  const url=input.url+'/info/refs?service=git-upload-pack';
  const response=await fetch(url,options);
  assert.equal(response.status,200);
  await response.arrayBuffer();
  const before=upstreamRequests.length;
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(id);
  const stopped=await fetch(url,options);
  assert.equal(stopped.status,403);
  await stopped.arrayBuffer();
  assert.equal(upstreamRequests.length,before);
  assert.equal(proxy.activeJobCount(),0);
  return {code:1,out:'task stopped'};
 });
 try {
  const task=db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  const r=await gitRemoteTool({task_id:id,space_id:'private',task},{host:'github',action:'ls-remote',repo:'alice/public-repo'});
  assert.equal(r.exitCode,1);
 } finally {
  if(prev===undefined)delete process.env.HERALD_GIT_HTTPS;else process.env.HERALD_GIT_HTTPS=prev;
  setGitHelperRunnerForTests(null);
  setGitHttpsProxyForTests(null);
 }
});

test('local checkout locking follows member and session mounts',async()=>{
 const {checkoutLockKey}=await import('../core/tools/gitremote.ts');
 const task=(userId,session_key)=>({id:session_key,session_key,space_id:'team',
  origin:JSON.stringify({platform:'web',memberWorkspace:true,userId})});
 const one=task('first','a'),two=task('second','b'),another=task('first','c');
 const checkout='/workspace/repos/project';
 assert.equal(checkoutLockKey(one,checkout),checkoutLockKey(another,'/workspace/repos/./project'));
 assert.notEqual(checkoutLockKey(one,checkout),checkoutLockKey(two,checkout));
 assert.notEqual(checkoutLockKey(one,'/session/git/project'),checkoutLockKey(another,'/session/git/project'));
});
