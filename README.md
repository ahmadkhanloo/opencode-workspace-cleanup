# OpenCode Workspace Cleanup

OpenCode Desktop port of [`dsh-workspace-hygiene`](https://github.com/taoshi1999/dsh-workspace-hygiene) (MIT).
Review workspace artifacts, identical files and near-duplicate text before moving selected files into a recoverable archive. The classification rules, ignore reader, cleanliness formula, hash-bound expiring plans, recoverable archive and restore journal are the **vendored upstream engine** in `engine/src/` (see `engine/UPSTREAM-README.md` and `engine/LICENSE`); this package only adds a GUI plugin and a CLI wrapper around it.

## Install

Requires OpenCode Desktop V2 with GUI plugin contract 1.22 or later, and Node.js 22 or later.

```sh
opencode plugin add github:ahmadkhanloo/opencode-workspace-cleanup#v0.9.0
```

In **Settings > Extensions > Plugins**, review the requested process permission and enable the plugin. Open **Workspace Cleanup** with `/cleanup`.

## OpenCode plugin configuration

As an alternative to the CLI, add this entry to the `plugins` array in
`~/.config/opencode/opencode.json`. Keep your other entries and use only one
installation method for this plugin.

```json
{
  "plugins": ["github:ahmadkhanloo/opencode-workspace-cleanup#v0.9.0"]
}
```

Restart OpenCode Desktop, then review and enable the plugin in **Settings > Extensions > Plugins**.

## Native OpenCode Desktop integration

This is a GUI plugin for **OpenCode Desktop V2 only**. The [package export](./package.json)
`./gui-experimental` points to [plugin.toml](./plugin.toml), which declares
`workspace-cleanup` and GUI contract `1.22`. The [Desktop entry point](./init.js)
uses `plugin.defineWindow` from `@opencode/plugin` and registers its panel with `ctx.AddPanel`.

The window registers `/cleanup` with `ctx.AddCommand`. Run it in an open workspace to see **Workspace Cleanup**.

## Use

- Type `/cleanup` in the composer, or open **Workspace Cleanup** from the session side panel's `+` menu.
- The **Overview** lists cleanup suggestions and uncertain files with reasons and per-file actions. Use **Load more** to continue in the same view. A limited or incomplete scan is explicitly labeled.
- **All files** provides older-version and needs-review filters. **Similar** keeps pairwise comparison; **Archive** provides restore and history.
- Selected files appear in a fixed bottom bar. Expand it to inspect and remove individual selections, or keep, archive, or recycle the selection. Archive and recycle actions require a preview and confirmation.
- A kept decision is scoped to the file size and modification time; a changed file returns for review, and matching kept files are excluded from advanced cleanup plans. Legacy decisions without those attributes are reviewed again.
- **Advanced** contains automatic-plan generation, mode settings and scan details.
- **Troubleshooting & repair** (on Overview and on the scan error screen) shows whether the helper files were written by the runtime (`Ready`) or directly with Node (`Node fallback`), the helper path, collected error reasons and a **Repair helper** button. If `App.WriteDataFileAsync` is refused (for example `plugin data quota (64 MiB combined) exceeded`), the gzip+base64 packed helper files (`helper-packed.js`) are written directly with Node in chunks and unpacked into the temp folder. Repair rewrites them with Node and retries the scan; it downloads and installs nothing. Node.js must be on `PATH` or in `C:\Program Files\nodejs`.
- The panel scans the routed session's workspace folder and shows:
  - the upstream **cleanliness score** `round(100 − 70×disposable/N − 20×intermediate/N − 10×uncertain/N)` with its penalty breakdown, assessed file count `N`, and a **provisional** badge when the scan is bounded/incomplete;
  - the five value classes — **protected**, **valuable**, **intermediate**, **disposable**, **uncertain** — and the candidate count/bytes;
  - evidence the scan excluded from the score (`.git`, dependency dirs, `.workspace-cleanup`, tests/data, ...);
  - candidate artifacts with class, recommended action, value score, reasons, purpose, size/age and suggested archive/catalog path.
- **Generate plan** calls upstream `planWorkspace` (reference protection, hash-bound token, TTL). **Confirm & organize** calls `applyPlan` with the token; nothing is permanently deleted — `delete` recommendations are quarantined into `<root>/.workspace-cleanup/archive/<runId>/` and recorded in the run journal. **Decline** leaves everything untouched.
- **Rollback** / **Run history** calls upstream `restoreRun` (conflicts are reported, never overwritten).
- **Manual/Automatic** is a per-workspace convenience preference stored with the plugin `Store`: even in Automatic, the panel only suggests a plan below the threshold and still waits for explicit confirmation.

New projects use `workspace-cleanup.config.json`, `.cleanupignore` and `.workspace-cleanup`. Existing project settings, ignore rules and archives remain readable under the previous names. If both ignore files exist, their rules are combined.

## Workspace files

Open **All files** in the Workspace Cleanup panel. Filter by older versions or items needing review. Protected files can be reviewed where the workspace policy allows reading them. The inventory observes the scan limits and omits excluded trees such as dependencies, private directories, Git metadata and the cleanup state.

**Find matches** reports byte-identical files and code/text with at least 90% token overlap. Filename versions (for example `report-v2.md`) and modification dates help identify older versions. A disagreement is marked **Needs review**. Select a match to see changed lines, dates and similarity. The comparison loads on demand, with side-by-side columns that wrap in narrower panels. Matches are bounded to 2,000 files, 256 MiB total and 32 MiB per file. Changed-line previews support UTF-8 code and text up to 256 KiB and 1,200 lines per file.

Choose **Keep**, **Archive**, or **Recycle**, then review the selected paths before confirming. The same confirmation works for one file or a group. Windows **Recycle** uses the system Recycle Bin and cancels if the Windows Shell would delete permanently. Recycle Bin recovery is through Windows. In **Archived files**, select one or several files to restore to their original paths. Existing files are preserved if there is a conflict.

## CLI

`scripts/workspace-cleanup.mjs` wraps the engine so the same commands work from a terminal:

```powershell
$wh = ".\scripts\workspace-cleanup.mjs"
node $wh scan    --root "D:\path\to\project"            # human summary
node $wh scan    --root "D:\path\to\project" --json --limit 200
node $wh similar --root "D:\path\to\project" --json --limit 200
node $wh plan    --root "D:\path\to\project" --json     # planId + token; --exclude accepts a URI-encoded JSON array of paths; add --include-review/--include-retain/--include-medium
node $wh apply   --root "D:\path\to\project" --plan ID --token TOKEN --json
node $wh restore --root "D:\path\to\project" --run RUN_ID --json
node $wh status  --root "D:\path\to\project" --json
node $wh explain --root "D:\path\to\project" --path "results/run1/output.json" --json
```

## Configuration

Per-workspace, both optional:

- `<root>/workspace-cleanup.config.json` — same schema as upstream (`mode`, `cleanlinessThreshold`, `minAgeHours`, `maxArchiveFiles`, `maxArchiveBytes`, `managedRoots`, `verificationCommands`, `archiveRoot`, `valuePolicy.retainPatterns`/`discardPatterns`/`organization`, ...). Port defaults on top of upstream: `catalogEnabled: false` (no per-entry metadata JSON files unless you enable it), `writeReports: false`, `autoScan: false`, `maxScanFiles: 50000`. If the scan is still truncated, raise `maxScanFiles`; a provisional scan cannot be used for a plan.
- `<root>/.cleanupignore` — upstream's deliberately simple monotonic ignore patterns (`scratch/keep/**`, `*.tgz`, ...; leading `!` is not supported).

## Port scope vs upstream DSH

- The vendored engine handles value policy, protected/tracked/reference checks, `planWorkspace`, `applyPlan`, `restoreRun`, `status`, `explainPath`, `.cleanupignore`, archive/journal.
- Upstream's DSH **hygiene Agent conversation** and headless LLM reviewer (which provide model/task context for `task-context` evidence and private hygiene chat) have no equivalent in the OpenCode plugin API. Classification therefore runs with upstream's deterministic rules/evidence only (`rules-only classification`), which upstream itself falls back to when no model context exists.
- Upstream's `Config` schemastery export is removed in `engine/src/config.js`; `resolveConfig()` is unchanged and authoritative. `@deepseek-ai/schemastery` is not needed at runtime.
- The Overview loads attention items in batches, preserving access to all items in the scan. Review every page of the plan before confirming. Excluding a path builds a fresh plan and token, which can bring in other candidates. Standard cleanup plans use the internal archive. The file review also supports explicit Windows Recycle Bin requests. Project checks are off by default. Enable them only for trusted projects after reviewing the commands. A failing baseline stops the move. A failed post-check leaves the run available for rollback.

## Files

- `plugin.toml` — manifest (`contract = "1.22"`, capability `process`)
- `init.js` — window half: `/cleanup` command, session panel, runs the CLI through `Process`
- `helper-sources.js` / `helper-packed.js` — generated helper bundles for the runtime write and the direct Node fallback
- `engine/src/` — vendored upstream engine (MIT)
- `engine/UPSTREAM-README.md`, `engine/LICENSE` — upstream docs and license
- `scripts/workspace-cleanup.mjs` — CLI wrapper over the engine
- `tests/workspace-dashboard.cjs` — panel and helper tests (`node tests/workspace-dashboard.cjs`)

If the panel shows a load/permission error after an update, toggle/reload the plugin in **Settings > Extensions > Plugins**; the plugin needs the `process` capability and `node` on PATH (or in `C:\Program Files\nodejs`).
