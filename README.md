# OpenCode Workspace Cleanup

A review-first OpenCode Desktop plugin for workspace artifact assessment, exact duplicate detection, similar-text review, recoverable archiving, verification checks, and rollback.

## Install

Copy the repository init.js, plugin.toml, ngine/, and README.md to ~/.config/opencode/plugins/workspace-cleanup/. Copy scripts/workspace-cleanup.mjs and scripts/workspace-similarity.mjs to ~/.config/opencode/scripts/. Enable workspace-cleanup in OpenCode Desktop Extensions. The plugin requires the process capability to run Node.

## Use

Open **Workspace Cleanup** from the side panel or run /cleanup. Scan the workspace, review the score and candidates, then generate a plan. Nothing moves until you confirm. All normal delete recommendations are quarantined in .workspace-cleanup/archive/<runId>/ and can be restored.

## Similar files

Find matches checks exact SHA-256 duplicates and same-extension text files with at least 90% three-token-shingle overlap. It shows the pair, timestamps, size, and Plan archive buttons. Planning one side rechecks both files and archives only the selected side. Tracked, ignored, protected, changed, or out-of-scope files are rejected.

## Safety

The Desktop wrapper forces reversible quarantine and disables permanent deletion, including when a workspace config requests autonomous deletion. Plans are hash-bound and expire. Optional project checks can run before and after a move. A failed check leaves the run available for rollback.

## Configuration

New workspaces can use workspace-cleanup.config.json and .cleanupignore. Legacy workspace-hygiene.config.json, .hygieneignore, and .dsh-hygiene state remain readable.

## CLI


ode scripts/workspace-cleanup.mjs scan --root DIR --json


ode scripts/workspace-cleanup.mjs similar --root DIR --json


ode scripts/workspace-cleanup.mjs restore --root DIR --run RUN_ID --json
