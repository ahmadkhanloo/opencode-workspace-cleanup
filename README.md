# OpenCode Workspace Cleanup

Review workspace artifacts, identical files and near-duplicate text before moving selected files into a recoverable archive.

## Install

Requires OpenCode Desktop V2 with GUI plugin contract 1.22 or later, and Node.js 22 or later.

```sh
opencode plugin add github:ahmadkhanloo/opencode-workspace-cleanup#v0.6.2
```

In **Settings → Extensions → Plugins**, review the requested process permission and enable the plugin. Open **Workspace Cleanup** with `/cleanup`.

## OpenCode plugin configuration

As an alternative to the CLI, add this entry to the `plugins` array in
`~/.config/opencode/opencode.json`. Keep your other entries and use only one
installation method for this plugin.

```json
{
  "plugins": ["github:ahmadkhanloo/opencode-workspace-cleanup#v0.6.2"]
}
```

Restart OpenCode Desktop, then review and enable the plugin in **Settings → Extensions → Plugins**.

## Native OpenCode Desktop integration

This is a GUI plugin for **OpenCode Desktop V2 only**. The [package export](./package.json)
`./gui-experimental` points to [plugin.toml](./plugin.toml), which declares
`workspace-cleanup` and GUI contract `1.22`. The [Desktop entry point](./init.js)
uses `plugin.defineWindow` from `@opencode/plugin` and registers its panel with `ctx.AddPanel`.

The window registers `/cleanup` with `ctx.AddCommand`. Run it in an open workspace to see **Workspace Cleanup** and the workspace score. **Find matches** checks for duplicate and similar files. Scanning does not move files.

## Review and restore

- **Scan** shows the workspace score and archive candidates. Nothing moves until you confirm a plan.
- **Find matches** detects byte-identical files and same-extension text files with at least 90% three-token-shingle overlap. You can choose which member of a pair to archive.
- Before applying a plan, the plugin rechecks file hashes. It protects tracked, ignored, changed, and out-of-scope files.
- The Desktop workflow archives selected files to `.workspace-cleanup/archive/<runId>/` and supports restoring an archive. It disables permanent deletion.

The plugin reads `workspace-cleanup.config.json` and `.cleanupignore`. Legacy `workspace-hygiene.config.json`, `.hygieneignore`, and `.dsh-hygiene` are also supported.

## CLI

```sh
node scripts/workspace-cleanup.mjs scan --root DIR --json
node scripts/workspace-cleanup.mjs similar --root DIR --json
node scripts/workspace-cleanup.mjs restore --root DIR --run RUN_ID --json
```
