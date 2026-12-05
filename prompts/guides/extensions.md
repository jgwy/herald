# Writing your own tools and extensions

You can extend yourself without a deployment of the code. Everything goes through `owner_config action=extension`.

## Small tools (no approval)
- `op=tool_save` with a folder in the workspace holding `tool.json` (name, description, input schema) and `run.mjs`
  (reads the arguments as JSON on stdin, prints the result). It runs in your task container, with your rights only.
- `op=tool_list`, `op=tool_remove`.

## Extensions (installed into the service)
An extension is a folder with `extension.json` (name = folder name, version, description, `herald` = the kernel versions
it needs) and `index.ts` exporting a HeraldExtension (see docs/en/extensions.md and docs/en/extensions.md).
1. `op=api` shows the SDK surface; `op=source name=<x>` gives an installed extension's source to start from.
2. Write it in the workspace; `op=check path=<folder>` type-checks it.
3. `op=try path=<folder> tool=<name> args={…}` runs it in a sandbox with fake credentials (`secrets`) and fake network
   answers (`mock`). Never put real credentials there.
4. `op=install path=<folder>` asks the owner; it is installed only after his yes. Routes need a restart.
5. `op=list|logs|disable|enable|rollback|remove` afterwards.

Credentials an extension needs: `owner_config action=secret op=define` declares a form; the owner fills it in on the
dashboard; the extension reads it by name. Never ask for a key in chat.
