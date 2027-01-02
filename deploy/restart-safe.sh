#!/bin/bash
# Restart Herald without interrupting work. Running tasks survive a restart: host drivers (KillMode=process) and the
# detached containers of container harnesses are re-adopted by the new process (core/tasks/scheduler.ts recoverTasks).
# Waits only for what cannot survive: outside submits in flight and the git helper. Up to 2h.
# Refuses while any server source file fails to parse.
# Read the same deployment paths and network names as install.sh.
script_dir="$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")"
. "$script_dir/instance.sh" || exit 1
app=$HERALD_APP_DIR
if [ ! -f "$HERALD_ETC_DIR/instance.env" ] && [ -f "$instance_dir/../core/main.ts" ]; then
  app=$(cd "$instance_dir/.." && pwd)
fi
data=$HERALD_DATA
db=$data/control/herald.sqlite
command -v sqlite3 >/dev/null || { echo "restart-safe needs the sqlite3 command (e.g. apt install sqlite3)"; exit 4; }
unit=$HERALD_SERVICE
cd "$app" || exit 1
bad=$(node -e '
const fs=require("fs"),{stripTypeScriptTypes}=require("node:module");let bad=[];
const walk=d=>{try{return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(d+"/"+e.name):[d+"/"+e.name]);}catch{return [];}};
const ts=["core","channels","harnesses"].flatMap(walk).filter(f=>f.endsWith(".ts"));
for(const p of ts){
 try{stripTypeScriptTypes(fs.readFileSync(p,"utf8"));}catch(e){bad.push(p+": "+e.message.split("\n")[0]);}}
console.log(bad.join("\n"));' 2>/dev/null)
for f in core/*.mjs core/*/*.mjs channels/*/*.mjs harnesses/*/*.mjs prompts/*.mjs deploy/worker/*.mjs; do [ -f "$f" ] && { node --check "$f" 2>/dev/null || bad="$bad
$f: node --check failed"; }; done
if [ -n "$(echo "$bad" | tr -d "[:space:]")" ]; then echo "NOT restarting, syntax errors:$bad"; exit 2; fi
[ "$(systemctl show "$unit" -p KillMode --value)" = process ] || { echo "KillMode is not process: add KillMode=process to the unit (deploy/herald.service) so a restart keeps running tasks"; exit 3; }
for i in $(seq 1 720); do
  # An outside write in flight (the server is waiting for the remote answer) loses its result if the server restarts
  # under it: wait for the core's recorded operations started in the last 10 minutes, and for whatever an extension
  # counts in the view busy_work (one column, a count; e.g. a job submit that isn't a tool call).
  sub=$(sqlite3 "$db" "SELECT COUNT(*) FROM operations WHERE status='pending' AND created>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')" 2>/dev/null || echo 1)
  if [ "$(sqlite3 "$db" "SELECT COUNT(*) FROM sqlite_master WHERE type='view' AND name='busy_work'" 2>/dev/null)" = 1 ]; then
    sub=$((sub + $(sqlite3 "$db" "SELECT COALESCE(SUM(n),0) FROM busy_work" 2>/dev/null || echo 1)))
  fi
  if [ "$sub" = 0 ] && ! docker ps --filter "network=$HERALD_NET_INTERNAL" --format "{{.Image}}" | grep -q "^herald-git:"; then
    systemctl restart "$unit" || exit 5; echo "restarted $(date '+%Y-%m-%dT%H:%M:%S%z')"; exit 0; fi
  sleep 10
done; echo "gave up $(date '+%Y-%m-%dT%H:%M:%S%z')"
