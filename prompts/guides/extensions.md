# Developing extensions

An extension is a folder with `extension.json` (name = folder name, version, description, `herald` = the kernel versions
it needs) and `index.ts` exporting a `HeraldExtension` (see `docs/en/extensions.md` and the reference extensions under
`examples/`). Standalone extensions can also be loaded via `HERALD_EXTENSIONS`.

Key SDK primitives (server via `@herald/sdk`, dashboard via `@herald/sdk/web`):
- Storage and audit: `createExtensionStore`, `recordExtensionAudit`.
- Isolated execution and network: `runReadOnlyContainer`, `createScopedHttpProxy`.
- Dashboard hooks: `useHeraldState`, `useHeraldApi`, `useHeraldRoute`.

Build the product in a separate repository. Use the matching `@herald/dev` archive and the public SDK.

1. Run `herald-dev init my-product` to create a starter. Put business logic in separate modules and declare required capabilities in the manifest.
2. Run `herald-dev check my-product`, `herald-dev test my-product` and `herald-dev build my-product`. Use synthetic data in tests.
3. Have the operator review the artifact, including code that runs in the host process. Configure `HERALD_EXTENSIONS` to point to the built extension, rebuild the dashboard if needed, and restart the service.

Credentials an extension needs: `owner_config action=secret op=define` declares a form; the owner fills it in on the
dashboard; the extension reads it by name. Never ask for a key in chat.
