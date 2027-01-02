// Runs inside the worker. Keep custom paths, loader options and all other MCP
// settings local to the container, never in the Docker client's environment.
const env = Object.create(null);
const prefix = 'HERALD_STDIO_';
for (const [key, value] of Object.entries(process.env)) {
 if (!key.startsWith(prefix)) {
  env[key] = value;
  continue;
 }
 const name = key.slice(prefix.length);
 if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) env[name] = Buffer.from(value, 'base64').toString();
}
// Replace this shim to keep the MCP server's stdin/stdout and signals intact.
process.execve('/usr/bin/env', ['env', '--', ...process.argv.slice(2)], env);
