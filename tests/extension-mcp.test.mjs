import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test("an extension's MCP servers reach the tasks of their audience, after config/mcp.json's, never twice", async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-ext-mcp-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db} = await import('../core/store.ts');
 await import('../channels/cli/guest.ts');
 t.after(() => db.close());
 const {extensions} = await import('../core/extensions.ts');
 const {mcpServersFor} = await import('../core/container/mcp.ts');
 let token = '';
 extensions.push({name: 'svc', dir, manifest: {name: 'svc', version: '1', description: ''},
  mcpServers: () => token ? [{name: 'svc', url: 'https://svc.example/mcp', headers: {Authorization: 'Bearer ' + token}, audience: ['owner', 'member']}] : []});
 extensions.push({name: 'bad', dir, manifest: {name: 'bad', version: '1', description: ''},
  mcpServers: () => [{name: 'herald', url: 'https://x/mcp'}, {name: 'svc', url: 'https://dup/mcp'}, {name: 'only-owner', command: 'npx'}]});
 extensions.push({name: 'boom', dir, manifest: {name: 'boom', version: '1', description: ''}, mcpServers: () => { throw new Error('no'); }});
 const owner = {space_id: 'co', mode: 'work', origin: JSON.stringify({isOwner: true})};
 const member = {space_id: 'co', mode: 'qa', origin: JSON.stringify({isOwner: false})};
 const guest = {space_id: 'guest', mode: 'work', origin: JSON.stringify({cli: true, cliUser: 'u1'})};
 const names = task => mcpServersFor(task).map(s => s.name);

 // Not configured yet: svc brings nothing, so the other extension's server of that name is the one; the reserved name and
 // a throwing extension never get through.
 assert.deepEqual(names(owner), ['svc', 'only-owner']);
 assert.equal(mcpServersFor(owner)[0].url, 'https://dup/mcp');
 token = 'abc';
 assert.deepEqual(names(owner), ['svc', 'only-owner']);
 assert.equal(mcpServersFor(owner)[0].url, 'https://svc.example/mcp');
 assert.equal(mcpServersFor(owner)[0].headers.Authorization, 'Bearer abc');
 // A member gets the server meant for members, not the owner-only one; a CLI member gets neither.
 assert.deepEqual(names(member), ['svc']);
 assert.deepEqual(names(guest), []);
});
