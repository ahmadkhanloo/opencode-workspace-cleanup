# OpenCode Workspace Cleanup

Review workspace artifacts, identical files and near-duplicate text before moving selected files into a recoverable archive.

## Install

Requires OpenCode Desktop V2 with GUI plugin contract 1.22 or later, and Node.js 22 or later.

```sh
opencode plugin add github:ahmadkhanloo/opencode-workspace-cleanup#v0.6.1
```

In **Settings → Extensions → Plugins**, review the requested process permission and enable the plugin. Open **Workspace Cleanup** with `/cleanup`.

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
