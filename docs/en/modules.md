[简体中文](../zh/modules.md)

# Module selection

The normal installation includes the dashboard and CLI. For a smaller service, save this as `modules.json` and set `HERALD_MODULES` to its absolute path in both the build and service environments.

```json
{
  "dashboard": false,
  "cli": false,
  "channels": [],
  "harnesses": ["codex"],
  "extensions": []
}
```

```sh
export HERALD_MODULES="$PWD/modules.json"
pnpm install --prod --frozen-lockfile
pnpm build
pnpm start
```

Configure the chosen harness and worker separately. This example starts a control service without a web build. The existing dashboard files stay on disk and are not served. Authentication, health monitoring, the [HTTP API](client.md), chat, tasks, documents, artifacts and hooks of selected extensions remain available. With the CLI disabled, its login, download and command endpoints are absent. Protect the service behind the same reverse proxy and use the normal sign-in and provisioning flow before disabling the dashboard.

Lists select component directory names in load order. An omitted list retains normal discovery. An empty list disables that kind. When specified, each list replaces the corresponding profile selection and also filters external paths. Set the usual external paths and replacement flags. An explicit extension list skips [the legacy installation registry](extensions.md#14-self-installed-extensions). Before switching, back up the approved versions and provide directories for all required extensions. Duplicate names and missing selections are configuration errors. Services provided by an extension should be loaded before consumers. Declare minimum host features in `requiresSdk` and resolve versioned services when used.

Use the same module file for Vite and Node. If you enable the dashboard, install development dependencies and rebuild with `pnpm build`. Allow only trusted operators to change components. In-process extensions have host privileges. Module selection controls loading and cannot grant a user access to data.

The [developer toolkit](devkit.md) builds external extensions. See [scoped connections](connections.md) and [task events](task-events.md) for authenticated service integrations. Host extensions can also import task services from `@herald/sdk/tasks` and channel APIs from `@herald/sdk/messaging`.
