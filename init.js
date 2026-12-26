const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// Workspace Cleanup — OpenCode Desktop port of dsh-workspace-hygiene.
//
// The window half only renders and collects clicks. Every scan, value
// classification, cleanliness score, plan, confirmed organization (recoverable
// archive) and restore is performed by ../scripts/workspace-cleanup.mjs, which
// wraps the vendored upstream engine (../engine/src, MIT).

const helperSources = require("./helper-sources.js");
const NODE_CANDIDATES = ["node", "C:\\Program Files\\nodejs\\node.exe"];
const MAX_CANDIDATES_SHOWN = 60;
const MAX_PLAN_ENTRIES_SHOWN = 60;

const CLASS_TONE = {
  protected: "neutral",
  valuable: "success",
  intermediate: "warning",
  disposable: "danger",
  uncertain: "accent",
};
const ACTION_TONE = {
  retain: "success",
  archive: "warning",
  delete: "danger",
  review: "accent",
};

module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  const I18n = ctx.GetService("I18n");
  const Sessions = ctx.GetService("Sessions");
  const Process = ctx.GetService("Process");
  const App = ctx.GetService("App");
  let helperReady;
  function prepareHelper() {
    if (!helperReady) {
      helperReady = (async () => {
        const directory = "node-helper-0.6.2";
        for (const [filename, source] of Object.entries(helperSources)) {
          const result = await App.WriteDataFileAsync(directory + "/" + filename, source, { temp: true, createDirs: true });
          if (!result?.ok) throw new Error("Could not prepare the workspace cleanup helper.");
        }
        return App.TempDir() + "/" + directory + "/scripts/workspace-cleanup.mjs";
      })().catch(error => { helperReady = undefined; throw error; });
    }
    return helperReady;
  }
  let Composer = null;
  let Store = null;
  try {
    Composer = ctx.GetService("Composer");
  } catch (_e) {
    // optional fallback for the workspace folder
  }
  try {
    Store = ctx.GetService("Store");
  } catch (_e) {
    // optional: mode preference is not saved without Store
  }
  const modesStore = Store ? Store.Value("workspaceModes", {}) : null;
  const changed = ctx.CreateSignal();

  let state = {
    status: "idle", // idle | scanning | ready | error
    phase: "", // "" | scanning | planning | applying | restoring
    attempt: 0,
    root: "",
    scan: null,
    error: "",
    actionError: "",
    actionNote: "",
    plan: null,
    run: null,
    statusInfo: null,
    filter: "all",
    sections: { candidates: true, excluded: false, history: false },
  };

  function toggleSection(id, open) {
    state = { ...state, sections: { ...(state.sections || {}), [id]: !!open } };
    changed.Fire();
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + " MB";
    if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
    return v + " B";
  }

  function fmtNum(n) {
    return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function scoreTone(score) {
    if (score >= 80) return "success";
    if (score >= 50) return "warning";
    return "danger";
  }

  function scoreLabel(score) {
    if (score >= 90) return "Clean";
    if (score >= 80) return "Mostly clean";
    if (score >= 50) return "Needs tidying";
    return "Cluttered";
  }

  function workspaceRoot() {
    let dir = "";
    try {
      const s = Sessions.Routed();
      if (s && s.directory) dir = s.directory;
    } catch (_e) {
      // fall through to the composer
    }
    if (!dir && Composer) {
      try {
        dir = Composer.Directory() || "";
      } catch (_e) {
        // no composer in this screen
      }
    }
    return dir;
  }

  function parseJson(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{")) {
        try {
          return JSON.parse(lines[i]);
        } catch (_e) {
          // keep looking
        }
      }
    }
    return null;
  }

  async function runCli(args, timeoutSec) {
    const script = await prepareHelper();
    let lastError = "";
    for (const program of NODE_CANDIDATES) {
      let res;
      try {
        res = await Process.RunAsync({ program, args: [script, ...args], timeout: timeoutSec });
      } catch (e) {
        lastError = String((e && e.message) || e);
        continue;
      }
      if (res && res.error) {
        lastError = res.error;
        continue;
      }
      const data = parseJson(res && res.stdout);
      if (data) return { res, data };
      const detail = String((res && (res.stderr || res.stdout)) || "").trim().slice(0, 300);
      throw new Error(
        "Scanner returned no result" + (detail ? ": " + detail : " (exit " + (res && res.code) + ")")
      );
    }
    throw new Error(
      "Could not start Node.js (" + lastError + "). Check that node is on PATH or installed in C:\\Program Files\\nodejs."
    );
  }

  function currentMode(root) {
    const r = root || state.root;
    const saved = modesStore ? modesStore.Get() || {} : {};
    const fromScan = state.scan && state.scan.settings ? state.scan.settings.mode : "";
    const m = saved[r] || fromScan || "manual";
    return m === "automatic" ? "automatic" : "manual";
  }

  function setMode(mode) {
    const root = state.root || workspaceRoot();
    if (!root) return;
    const next = Object.assign({}, modesStore.Get() || {});
    next[root] = mode === "automatic" ? "automatic" : "manual";
    modesStore.Set(next);
    changed.Fire();
  }

  async function loadStatus(root) {
    try {
      const { data } = await runCli(["status", "--root", root, "--json"], 60);
      if (data && data.ok && state.root === root) {
        state = { ...state, statusInfo: data };
        changed.Fire();
      }
    } catch (_e) {
      // status is informational only
    }
  }

  function scanWorkspace() {
    const root = workspaceRoot();
    const attempt = state.attempt + 1;
    state = {
      ...state,
      status: "scanning",
      phase: "scanning",
      similar: null, similarPage: 0,
      attempt,
      root: root || state.root,
      run: state.root === root ? state.run : null,
      statusInfo: state.root === root ? state.statusInfo : null,
      actionNote: state.root === root ? state.actionNote : "",
      error: "",
      actionError: "",
      plan: null,
    };
    changed.Fire();
    task.spawn(async () => {
      try {
        if (!root) throw new Error("This window has no workspace folder to scan.");
        const { data } = await runCli(["scan", "--root", root, "--json", "--limit", "500"], 180);
        if (state.attempt !== attempt) return;
        if (!data.ok) throw new Error(data.error || "Scan failed");
        state = {
          ...state,
          status: "ready",
          phase: "",
          root: data.root || root,
          scan: data,
          error: "",
        };
        changed.Fire();
        loadStatus(data.root || root);
      } catch (e) {
        if (state.attempt !== attempt) return;
        state = {
          ...state,
          status: "error",
          phase: "",
          scan: null,
          error: String((e && e.message) || e),
        };
        changed.Fire();
      }
    });
  }

  function planBlockReason(pair = null) {
    const scan = state.scan;
    if (!scan) return "Run a scan first.";
    if (scan.truncated || (scan.score && scan.score.complete === false)) {
      return "This scan is provisional (bounded). A plan cannot be built from an incomplete scan; raise maxScanFiles in workspace-cleanup.config.json.";
    }
    if (!pair && !scan.candidateCount) return "No candidate artifacts were found.";
    return "";
  }

  function buildPlan(excluded = [], pair = null) {
    const root = state.root || workspaceRoot();
    if (!root || root !== workspaceRoot() || state.phase) return;
    const blocked = planBlockReason(pair);
    if (blocked) {
      state = { ...state, actionError: blocked };
      changed.Fire();
      return;
    }
    state = { ...state, plan: null, phase: "planning", actionError: "", actionNote: "", run: null };
    changed.Fire();
    task.spawn(async () => {
      try {
        const { data } = await runCli(["plan", "--root", root, "--json", "--limit", "50000",
          ...(pair ? ["--pair", encodeURIComponent(JSON.stringify(pair))]
            : ["--exclude", encodeURIComponent(JSON.stringify(excluded))])], 300);
        if (!data.ok) throw new Error(data.error || "Plan failed");
        if (data.entriesTruncated || data.entries.length !== data.selectedCount) {
          throw new Error("Incomplete plan. Reduce maxArchiveFiles and retry.");
        }
        if (data.entries.some(e => e.execution === "delete")) throw new Error("Permanent deletion blocked");
        state = { ...state, phase: "", plan: data, excluded, page: 0, reviewed: 0, verify: false };
      } catch (e) {
        state = { ...state, phase: "", actionError: "Plan failed: " + String((e && e.message) || e) };
      }
      changed.Fire();
    });
  }

  function declinePlan() {
    state = { ...state, plan: null, actionError: "", actionNote: "Plan declined. Nothing was moved." };
    changed.Fire();
  }

  function confirmPlan() {
    const plan = state.plan;
    const root = state.root || workspaceRoot();
    if (!plan || !root || root !== workspaceRoot() || state.phase) return;
    if (state.reviewed < lastPage(plan) || plan.entries.some(e => e.execution === "delete")) return;
    state = { ...state, phase: "applying", actionError: "", actionNote: "" };
    changed.Fire();
    task.spawn(async () => {
      try {
        const { data } = await runCli(
          ["apply", "--root", root, "--json", "--plan", plan.planId, "--token", plan.token,
            ...(plan.pair ? ["--pair", encodeURIComponent(JSON.stringify(plan.pair))] : []),
            ...(state.verify ? ["--verify", "--checks", encodeURIComponent(JSON.stringify(plan.checks))] : [])],
          state.verify ? 900 : 300
        );
        if (!data.ok) throw new Error(data.error || "Organization failed");
        if (data.counts && data.counts.deleted) throw new Error("Unexpected deletion in run " + data.runId);
        const q = (data.counts && data.counts.quarantined) || 0;
        state = {
          ...state,
          phase: "",
          plan: null,
          run: data,
          actionError: data.status !== "completed" || data.verification === "failed"
            ? "Run " + data.runId + " · " + data.status + " · checks: " + (data.verification || "skipped") + ". Review run history and rollback if needed."
            : "",
          actionNote: (data.verification === "passed" ? "Project checks passed before and after. " : "") + q + " file(s) quarantined into the recoverable archive (run " + data.runId + ").",
        };
      } catch (e) {
        state = {
          ...state,
          phase: "",
          plan: null,
          actionError: "Organization failed: " + String((e && e.message) || e),
        };
      }
      changed.Fire();
      if (!state.actionError) scanWorkspace();
      else loadStatus(root);
    });
  }

  function rollback(runId) {
    const root = state.root || workspaceRoot();
    if (!runId || !root || root !== workspaceRoot() || state.phase) return;
    state = { ...state, phase: "restoring", actionError: "", actionNote: "" };
    changed.Fire();
    task.spawn(async () => {
      try {
        const { data } = await runCli(["restore", "--root", root, "--json", "--run", runId], 180);
        if (!data.ok) throw new Error(data.error || "Restore failed");
        const conflicts = Array.isArray(data.conflicts) ? data.conflicts.length : 0;
        state = {
          ...state,
          phase: "",
          run: null,
          actionNote:
            "Restored " +
            (data.restored || 0) +
            " file(s) from run " +
            runId +
            (conflicts ? " (" + conflicts + " conflict(s) left in the archive)" : "") +
            ".",
        };
      } catch (e) {
        state = { ...state, phase: "", actionError: "Rollback failed: " + String((e && e.message) || e) };
      }
      changed.Fire();
      if (!state.actionError) scanWorkspace();
      else loadStatus(root);
    });
  }

  function badge(text, variant, extra) {
    return ui.badge(Object.assign({ text, variant, standard: true }, extra || {}));
  }

  function classBadge(cls) {
    return badge(cls || "unknown", CLASS_TONE[cls] || "neutral", { key: "class-" + cls });
  }

  function actionBadge(action) {
    return badge(action || "review", ACTION_TONE[action] || "subtle", { key: "action-" + action });
  }

  function findSimilar() {
    const root = state.root;
    if (state.phase || state.plan || root !== workspaceRoot()) return;
    state = { ...state, phase: "similar", actionError: "" };
    changed.Fire();
    task.spawn(async () => {
      try {
        const { data } = await runCli(["similar", "--root", root, "--json", "--limit", "200"], 180);
        if (!data.ok) throw new Error(data.error);
        state = { ...state, similar: data, similarPage: 0 };
      } catch (error) {
        state = { ...state, actionError: String(error.message || error), similar: null };
      } finally {
        state = { ...state, phase: "" };
        changed.Fire();
      }
    });
  }

  function similarFiles() {
    const results = state.similar;
    const items = [
      ui.row({ align: "center", gap: 8, w: "full" }, [
        ui.text("Similar files", { size: 14, weight: "semibold", grow: 1 }),
        ui.button({
          text: state.phase === "similar" ? "Comparing…" : results ? "Compare again" : "Find matches",
          variant: "outline", size: "small", disabled: !!state.phase || !!state.plan,
          onPress: findSimilar,
        }),
      ]),
      ui.text("Exact copies and text with at least 90% overlap. Select a file to preview its archive plan.",
        { size: 11, wrap: true, color: "text-weak" }),
    ];
    if (results) {
      const start = state.similarPage * 5;
      items.push(ui.text(results.count + (results.count === 1 ? " match · " : " matches · ") + results.checked + " checked" +
        (results.bounded ? " · limited scan (" + results.skipped + " skipped)" : ""),
        { size: 11, wrap: true, color: results.bounded ? "status-warning" : "text-weak" }));
      for (const match of results.matches.slice(start, start + 5)) {
        const identical = match.kind === "identical";
        const files = [match.left, match.right];
        items.push(ui.col({ w: "full", fill: "surface-1", radius: 12, pad: 12, gap: 8 }, [
          badge(identical ? "Identical bytes" : Math.floor(match.similarity * 100) + "% text overlap · review differences",
            identical ? "accent" : "warning"),
          ...files.map((file, index) => ui.col({ gap: 4, w: "full" }, [
            ui.text(file.path, { size: 12, mono: true, wrap: true, selectable: true }),
            ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
              ui.text(fmtBytes(file.size) + " · " + I18n.Date(file.modified, "dateTime"),
                { color: "text-weak", size: 11, grow: 1 }),
              file.readOnly ? badge("Protected", "neutral") : ui.button({
                text: "Plan archive", size: "small", variant: "outline",
                disabled: !!state.phase || !!state.plan || state.scan.truncated,
                onPress: () => buildPlan([], { keep: files[1 - index], move: file }),
              }),
            ]),
          ])),
        ]));
      }
      if (results.matches.length > 5) {
        const changePage = offset => {
          state = { ...state, similarPage: state.similarPage + offset };
          changed.Fire();
        };
        items.push(ui.row({ gap: 8, align: "center" }, [
          ui.button({ text: "Previous", disabled: start === 0, onPress: () => changePage(-1) }),
          ui.text((state.similarPage + 1) + " / " + Math.ceil(results.matches.length / 5)),
          ui.button({ text: "Next", disabled: start + 5 >= results.matches.length, onPress: () => changePage(1) }),
        ]));
      }
    }
    return ui.col({ w: "full", gap: 8, pad: 12, radius: 14, fill: "surface-2" }, items);
  }

  function renderScoreSection(scan) {
    const score = scan.score || {};
    const rows = [];
    rows.push(
      ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.col({ gap: 2, grow: 1, minW: 0 }, [
          ui.row({ align: "center", gap: 6 }, [
            ui.text("Workspace score", { size: 12, color: "text-weak" }),
            score.complete === false ? badge("provisional", "warning") : null,
          ].filter(Boolean)),
          ui.metric({
            value: score.score == null ? 0 : score.score,
            text: score.score == null ? "—" : String(score.score) + " / 100",
            size: 30,
            weight: "semibold",
            color: "text-strong",
            dir: "ltr",
          }),
        ]),
      ])
    );
    if (score.score != null) {
      rows.push(ui.progressBar({ value: score.score, max: 100, tone: scoreTone(score.score), height: 6 }));
      rows.push(
        ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
          ui.text(scoreLabel(score.score), { size: 12, color: "text-weak" }),
          ui.text(
            fmtNum(score.assessedFiles) +
              " assessed files · " +
              fmtNum(scan.totalFiles) +
              " total" +
              (scan.truncated ? " · bounded scan" : ""),
            { size: 11, color: "text-weak" }
          ),
        ])
      );
      const p = score.penalties || {};
      const vc = scan.valueCounts || {};
      const cls = ["protected", "valuable", "intermediate", "disposable", "uncertain"];
      rows.push(ui.collapsible({
        key: "score-detail", title: "Score breakdown", size: "small",
        open: !!state.sections.score, onToggle: ev => toggleSection("score", !!ev.open),
      }, [
        ui.col({ w: "full", gap: 8, pad: 8 }, [
          ui.row({ w: "full", wrap: true, gap: 6 }, cls.map(k =>
            badge(fmtNum(vc[k] || 0) + " " + k, CLASS_TONE[k], { key: "vc-" + k }))),
          ui.text("Residue −" + (Number(p.residue) || 0).toFixed(1) +
            " · Intermediate −" + (Number(p.intermediates) || 0).toFixed(1) +
            " · Uncertain −" + (Number(p.uncertain) || 0).toFixed(1),
            { size: 11, color: "text-weak", wrap: true }),
          ui.text(fmtBytes(scan.totalCandidateBytes) + " in candidates · " +
            fmtNum(scan.trackedCount || 0) + " Git-tracked files protected",
            { size: 11, color: "text-weak", wrap: true }),
        ]),
      ]));
    }
    return ui.col({ w: "full", gap: 6 }, rows);
  }

  function renderModeSection(scan) {
    const root = state.root || workspaceRoot();
    const mode = currentMode(root);
    const threshold =
      (scan && scan.settings && scan.settings.cleanlinessThreshold) || 80;
    const rows = [
      ui.segmented({
        key: "cleanup-mode",
        w: "full",
        showLabels: true,
        value: mode,
        items: [
          { id: "manual", label: "Manual" },
          { id: "automatic", label: "Automatic" },
        ],
        onChange: (ev) => {
          const v = ev && ev.value;
          if (v === "manual" || v === "automatic") setMode(v);
        },
      }),
      ui.text(
        mode === "manual"
          ? "Manual: nothing moves until you generate a plan, review it and confirm it."
          : "Automatic: after a scan below " +
              threshold +
              " with eligible candidates, a suggestion appears here; it still waits for your explicit confirmation before organizing.",
        { size: 11, color: "text-weak", wrap: true }
      ),
    ];
    if (
      mode === "automatic" &&
      scan &&
      scan.score &&
      scan.score.complete !== false &&
      scan.score.score < threshold &&
      scan.candidateCount > 0 &&
      !state.plan &&
      !state.run
    ) {
      rows.push(
        ui.col(
          {
            w: "full",
            pad: 8,
            gap: 4,
            radius: 8,
            fill: "surface-2",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.text(
              "Suggestion: cleanliness is " +
                scan.score.score +
                "/100 (below " +
                threshold +
                ") and " +
                scan.candidateCount +
                " artifact(s) are eligible for review.",
              { size: 11, color: "text-weak", wrap: true }
            ),
          ]
        )
      );
    }
    return ui.col({ w: "full", gap: 6 }, rows);
  }

  function lastPage(plan) {
    return Math.max(0, Math.ceil(plan.entries.length / MAX_PLAN_ENTRIES_SHOWN) - 1);
  }

  function showPage(page) {
    state = { ...state, page, reviewed: Math.max(state.reviewed, page) };
    changed.Fire();
  }

  function renderPlanSection(scan) {
    const root = state.root || workspaceRoot();
    const out = [];
    if (state.actionError) {
      out.push(ui.text(state.actionError, { size: 12, color: "status-danger", wrap: true }));
    }
    if (state.actionNote) {
      out.push(ui.text(state.actionNote, { size: 11, color: "text-weak", wrap: true }));
    }

    // Result of the latest apply (until rolled back or rescanned).
    if (state.run) {
      const r = state.run;
      const c = r.counts || {};
      out.push(
        ui.col(
          {
            key: "cleanup-run",
            w: "full",
            pad: 10,
            gap: 6,
            radius: 10,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.text("Last run — " + r.runId, { size: 12, weight: "semibold", color: "text-strong", truncate: true, grow: 1 }),
              badge(r.status || "completed", r.status === "completed" ? "success" : "warning"),
            ]),
            ui.text(
              "Quarantined " +
                (c.quarantined || 0) +
                " · deleted " + (c.deleted || 0) + " · failed " +
                (c.failed || 0) +
                " · conflicts " +
                (c.conflicts || 0) +
                " · " +
                fmtBytes(r.bytes),
              { size: 11, color: "text-weak" }
            ),
            ui.text("Archive: " + (r.archiveRoot || ".workspace-cleanup/archive"), {
              size: 10,
              color: "text-weaker",
              mono: true,
              wrap: true,
            }),
            ...(Array.isArray(r.errors) && r.errors.length
              ? r.errors.slice(0, 5).map((e, i) =>
                  ui.text(
                    "!" + (e.relativePath ? " " + e.relativePath + ": " : " ") + (e.message || e.error || "error"),
                    { key: "run-err-" + i, size: 10, color: "status-warning", wrap: true }
                  )
                )
              : []),
            ui.row({ gap: 6 }, [
              ui.button({
                text: state.phase === "restoring" ? "Restoring…" : "Rollback run",
                variant: "outline",
                size: "small",
                disabled: !!state.phase,
                onPress: () => rollback(r.runId),
              }),
            ]),
          ]
        )
      );
    }

    if (state.plan) {
      const p = state.plan;
      const entries = Array.isArray(p.entries) ? p.entries : [];
      const accounts = p.actionCounts || {};
      const start = state.page * MAX_PLAN_ENTRIES_SHOWN;
      const end = lastPage(p);
      out.push(
        ui.col(
          {
            key: "cleanup-plan",
            w: "full",
            pad: 10,
            gap: 6,
            radius: 10,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.text(root, { wrap: true, mono: true }),
            p.pair ? ui.text("Keep " + p.pair.keep.path + " · Archive only " + p.pair.move.path,
              { size: 12, wrap: true, color: "text-strong", weight: "semibold" }) : null,
            ui.text("Plan " + p.planId, { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
            ui.row({ w: "full", wrap: true, gap: 6, align: "center" }, [
              badge(p.selectedCount + " selected", "accent"),
              ...Object.keys(accounts)
                .filter((k) => accounts[k] > 0)
                .map((k) => badge((k === "delete" ? "quarantine" : k) + " " + accounts[k], ACTION_TONE[k] || "subtle", { key: "pc-" + k })),
              p.skippedCount ? badge(p.skippedCount + " skipped", "neutral", { key: "pc-skipped" }) : null,
              ui.text(fmtBytes(p.selectedBytes), { size: 11, color: "text-weak", mono: true, dir: "ltr" }),
            ].filter(Boolean)),
            ui.text(
              "Expires " +
                (p.expiresAt ? I18n.Date(p.expiresAt, "time") : "—") +
                " · nothing is permanently deleted; “delete” is quarantined to .workspace-cleanup/archive/<runId>/",
              { size: 11, color: "text-weak", wrap: true }
            ),
            ...(Array.isArray(p.warnings) && p.warnings.length
              ? p.warnings.slice(0, 5).map((w, i) =>
                  ui.text("! " + w, { key: "plan-warn-" + i, size: 10, color: "status-warning", wrap: true })
                )
              : []),
            ui.col(
              { w: "full", gap: 4 },
              entries.slice(start, start + MAX_PLAN_ENTRIES_SHOWN).map((e, i) =>
                ui.col(
                  {
                    key: "plan-entry-" + i,
                    w: "full",
                    gap: 2,
                    pad: 8,
                    radius: 8,
                    fill: "bg-base",
                    border: "border-weak",
                    borderWidth: 1,
                  },
                  [
                    ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
                      actionBadge(e.execution === "quarantine" ? "archive" : e.action),
                      classBadge(e.valueClass),
                      ui.text(fmtBytes(e.size), { size: 10, color: "text-weak", mono: true, dir: "ltr" }),
                      ui.text(Math.round(Number(e.ageHours) || 0) + "h old", { size: 11, color: "text-weak" }),
                    ]),
                    p.pair ? null : ui.button({
                      text: "Exclude & rebuild plan", size: "small", variant: "outline",
                      disabled: !!state.phase,
                      onPress: () => buildPlan([...state.excluded, e.relativePath]),
                    }),
                    ui.text(e.relativePath, { size: 11, color: "text-strong", mono: true, wrap: true }),
                    ui.text(
                      (e.purpose || (e.valueReasons || []).join(", ") || "") +
                        (e.suggestedName ? "  →  suggested name: " + e.suggestedName : ""),
                      { size: 11, color: "text-weak", wrap: true }
                    ),
                  ].filter(Boolean)
                )
              )
            ),
            end > 0 ? ui.row({ gap: 8, align: "center" }, [
              ui.button({ text: "Previous", disabled: !state.page, onPress: () => showPage(state.page - 1) }),
              ui.text("Page " + (state.page + 1) + " / " + (end + 1)),
              ui.button({ text: "Next", disabled: state.page >= end, onPress: () => showPage(state.page + 1) }),
            ]) : null,
            ui.text("File integrity: hashes checked on apply. " + state.excluded.length + " excluded.", { wrap: true }),
            p.checks.length ? ui.col({ gap: 4 }, [
              ui.text("Trusted projects only. Runs these commands before and after moving files:", { wrap: true }),
              ...p.checks.map(c => ui.text(JSON.stringify(c), { wrap: true, mono: true })),
              ui.button({
                text: state.verify ? "Project checks ON · turn off" : "Project checks OFF · enable",
                disabled: !!state.phase,
                onPress: () => { state = { ...state, verify: !state.verify }; changed.Fire(); },
              }),
            ]) : ui.text("No project checks configured."),
            p.entriesTruncated ? ui.text("Plan entry list is truncated in this view.", { size: 11, color: "text-weak" }) : null,
            ui.row({ gap: 8, align: "center" }, [
              ui.button({
                text: state.phase === "applying" ? "Organizing…" : "Confirm & organize",
                variant: "primary",
                size: "small",
                loading: state.phase === "applying",
                disabled: !!state.phase || !p.selectedCount || state.reviewed < end,
                onPress: () => confirmPlan(),
              }),
              ui.button({
                text: "Decline",
                variant: "outline",
                size: "small",
                disabled: !!state.phase,
                onPress: () => declinePlan(),
              }),
            ]),
          ].filter(Boolean)
        )
      );
    } else {
      const blocked = planBlockReason();
      const planning = state.phase === "planning";
      out.push(
        ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
          ui.text(
            planning
              ? "Building plan… checking references and file hashes"
              : blocked || "Review a plan before anything is moved.",
            { size: 11, color: "text-weak", grow: 1, wrap: true }
          ),
          ui.button({
            text: planning ? "Planning…" : "Generate plan",
            variant: "outline",
            size: "small",
            loading: planning,
            disabled: !!state.phase || !!blocked,
            onPress: () => buildPlan(),
          }),
        ])
      );
    }
    return out.length ? ui.col({ w: "full", gap: 8 }, out) : null;
  }

  function renderCandidates(scan) {
    const all = Array.isArray(scan.candidates) ? scan.candidates : [];
    const filters = [
      { id: "all", label: "All" },
      { id: "disposable", label: "Disposable" },
      { id: "intermediate", label: "Intermediate" },
      { id: "uncertain", label: "Uncertain" },
    ];
    const filter = state.filter || "all";
    const filtered = filter === "all" ? all : all.filter((c) => c.valueClass === filter);
    const rows = [
      ui.segmented({
        key: "cleanup-filter",
        w: "full",
        showLabels: true,
        value: filter,
        items: filters,
        onChange: (ev) => {
          const v = ev && ev.value;
          if (v) {
            state = { ...state, filter: v };
            changed.Fire();
          }
        },
      }),
    ];
    if (!filtered.length) {
      rows.push(
        ui.text(
          filter === "all"
            ? "No artifact candidates were found in this workspace."
            : "No " + filter + " candidates.",
          { size: 11, color: "text-weak", wrap: true }
        )
      );
    } else {
      for (const c of filtered.slice(0, MAX_CANDIDATES_SHOWN)) {
        rows.push(
          ui.col(
            {
              key: "cand-" + c.relativePath,
              w: "full",
              gap: 2,
              pad: 8,
              radius: 8,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
            },
            [
              ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
                classBadge(c.valueClass),
                actionBadge(c.action),
                badge("value " + (c.valueScore == null ? "?" : c.valueScore), "subtle", { key: "vs-" + c.relativePath }),
                c.confidence ? ui.text(c.confidence + " confidence", { size: 11, color: "text-weak" }) : null,
                ui.box({ grow: 1 }),
                ui.text(fmtBytes(c.size), { size: 10, color: "text-weak", mono: true, dir: "ltr" }),
                ui.text(Math.round(Number(c.ageHours) || 0) + "h old", { size: 11, color: "text-weak" }),
              ].filter(Boolean)),
              ui.text(c.relativePath, { size: 11, color: "text-strong", mono: true, wrap: true }),
              ui.text(c.purpose || (c.valueReasons || []).join(", ") || "", {
                size: 10,
                color: "text-weaker",
                wrap: true,
              }),
              c.suggestedName
                ? ui.text("Suggested name: " + c.suggestedName + (c.suggestedPath ? " · catalog " + c.suggestedPath : ""), {
                    size: 10,
                    color: "text-weaker",
                    mono: true,
                    wrap: true,
                  })
                : null,
            ].filter(Boolean)
          )
        );
      }
      const shownCount = Math.min(filtered.length, MAX_CANDIDATES_SHOWN);
      const moreInFilter = filtered.length - shownCount;
      const moreInScan = Math.max(0, (scan.candidateCount || 0) - all.length);
      if (moreInFilter > 0 || moreInScan > 0) {
        rows.push(
          ui.text(
            "Showing " +
              shownCount +
              " of " +
              filtered.length +
              (moreInScan > 0 ? " loaded candidates (" + fmtNum(scan.candidateCount) + " total in workspace)" : "") +
              ". Generate a plan to see every eligible action.",
            { size: 11, color: "text-weak", wrap: true }
          )
        );
      }
    }
    return ui.col({ w: "full", gap: 6 }, [
      ui.text("Candidates — " + fmtNum(filtered.length) + " shown of " + fmtNum(all.length) + " loaded", {
        size: 12,
        weight: "semibold",
        color: "text-strong",
      }),
      ...rows,
    ]);
  }

  function renderHistory() {
    const st = state.statusInfo;
    if (!st || !Array.isArray(st.runs) || !st.runs.length) return null;
    const rows = st.runs.filter(r => r.status !== "dry-run").slice(0, 8).map((r) =>
      ui.row({ key: "hist-" + r.runId, w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.col({ gap: 1, grow: 1, minW: 0 }, [
          ui.text(r.runId, { size: 11, mono: true, color: "text-weak", truncate: true }),
          ui.text(
            (r.counts && (r.counts.quarantined || 0)) +
              " quarantined · " +
              fmtBytes(r.bytes) +
              " · " +
              r.status,
            { size: 11, color: "text-weak" }
          ),
        ]),
        r.status === "completed"
          ? ui.button({
              text: "Rollback",
              variant: "outline",
              size: "small",
              disabled: !!state.phase,
              onPress: () => rollback(r.runId),
            })
          : null,
      ].filter(Boolean))
    );
    return ui.collapsible(
      {
        key: "cleanup-history",
        w: "full",
        title: "Runs & rollback history",
        open: !!(state.sections && state.sections.history),
        badge: String(st.runs.length),
        onToggle: (ev) => toggleSection("history", ev && ev.open),
      },
      [
        ui.col({ w: "full", pad: 8, gap: 6 }, [
          ui.text(
            "Archive: " +
              st.archiveRoot +
              " — " +
              fmtNum(st.counts.archivedFiles) +
              " archived file(s), " +
              fmtBytes(st.counts.archivedBytes),
            { size: 11, color: "text-weak", mono: true, wrap: true }
          ),
          ...rows,
        ]),
      ]
    );
  }

  function renderPanel(view) {
    const scan = state.scan;
    const version = [
      changed.Version(),
      state.status,
      state.phase,
      state.attempt,
      state.filter,
      state.plan ? state.plan.planId : "noplan",
      state.run ? state.run.runId : "norun",
      state.actionError ? "e" : "",
      state.actionNote ? "n" : "",
      state.statusInfo && state.statusInfo.runs ? state.statusInfo.runs.length : 0,
      JSON.stringify(state.sections || {}),
      state.root,
      scan ? scan.scannedAt : "",
      scan && scan.settings ? scan.settings.cleanlinessThreshold : "",
    ].join(":");
    if (state.status === "idle") {
      task.defer(() => {
        if (!state.phase && state.status === "idle") scanWorkspace();
      });
    }
    return view.Memo("workspace-cleanup-panel", version, () => {
      const rows = [];
      rows.push(
        ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
          ui.col({ gap: 1, grow: 1, minW: 0 }, [
            ui.text("Workspace Cleanup", { size: 14, weight: "semibold", color: "text-strong", truncate: true }),

          ]),
          ui.iconButton({
            icon: "refresh",
            label: "Rescan workspace",
            disabled: !!state.phase,
            onPress: () => scanWorkspace(),
          }),
        ])
      );
      if (state.root) {
        rows.push(
          ui.text(state.root, { size: 12, color: "text-weak", mono: true, wrap: true, selectable: true })
        );
      }

      if (state.error) {
        rows.push(ui.text(state.error, { size: 12, color: "status-danger", wrap: true }));
      }

      if (!scan) {
        if (state.status === "scanning" || state.status === "idle") {
          rows.push(
            ui.col({ w: "full", align: "center", gap: 8, py: 18 }, [
              ui.progressBar({ w: 170, indeterminate: true, tone: "accent" }),
              ui.text("Scanning workspace… classifying files and computing cleanliness", {
                size: 11,
                color: "text-weak",
              }),
            ])
          );
        }
        rows.push(
          ui.button({
            text: state.status === "scanning" ? "Scanning…" : "Try scan again",
            variant: "outline",
            size: "small",
            loading: state.phase === "scanning",
            disabled: !!state.phase,
            onPress: () => scanWorkspace(),
          })
        );
        return ui.col({ w: "full", pad: 16, gap: 12, fill: "bg-base", scrollY: true }, rows.filter(Boolean));
      }

      rows.push(ui.divider({ w: "full", color: "border-weak" }));
      rows.push(ui.col({
        w: "full", pad: 16, gap: 12, radius: 16, fill: "surface-1",
        gradient: ["surface-1", "surface-2"], angle: 180, border: "border-weak", borderWidth: 1,
      }, [
        ui.row({ w: "full", gap: 12, align: "center" }, [
          ui.col({ grow: 1, gap: 4 }, [
            ui.text("Estimated archive", { size: 12, color: "text-weak" }),
            ui.metric({ text: fmtBytes(scan.eligibleBytes || 0), value: scan.eligibleBytes || 0,
              size: 28, weight: "bold", dir: "ltr" }),
          ]),
          ui.col({ align: "end", gap: 4 }, [
            ui.text("Candidates", { size: 12, color: "text-weak" }),
            ui.metric({ text: fmtNum(scan.candidateCount), value: scan.candidateCount, size: 22, weight: "semibold" }),
          ]),
        ]),
        ui.divider({ w: "full", color: "border-weak" }),
        renderScoreSection(scan),
      ]));
      for (const file of scan.largest || []) {
        rows.push(ui.text(fmtBytes(file.size) + " · " + file.relativePath, { wrap: true, size: 11 }));
      }
      rows.push(ui.divider({ w: "full", color: "border-weak" }));
      rows.push(renderPlanSection(scan));
      if (!state.plan) rows.push(similarFiles());
      rows.push(renderModeSection(scan));

      rows.push(
        ui.collapsible(
          {
            key: "cleanup-candidates-section",
            w: "full",
            title: "Candidates & suggestions",
            open: !!(state.sections && state.sections.candidates),
            badge: String(scan.candidateCount || 0),
            onToggle: (ev) => toggleSection("candidates", ev && ev.open),
          },
          [ui.col({ w: "full", pad: 8, gap: 6 }, [renderCandidates(scan)])]
        )
      );

      rows.push(renderHistory());

      const excluded = (scan.coverage && scan.coverage.excludedPrefixes) || [];
      if (excluded.length) {
        rows.push(
          ui.collapsible(
            {
              key: "cleanup-excluded",
              w: "full",
              title: "Excluded from the score (protected / dependency / ignored trees)",
              open: !!(state.sections && state.sections.excluded),
              badge: String(excluded.length),
              onToggle: (ev) => toggleSection("excluded", ev && ev.open),
            },
            [
              ui.col(
                { w: "full", pad: 8, gap: 2 },
                excluded.slice(0, 60).map((p, i) =>
                  ui.text(p, { key: "exc-" + i, size: 11, color: "text-weak", mono: true, wrap: true })
                )
              ),
            ]
          )
        );
      }

      if (Array.isArray(scan.warnings) && scan.warnings.length) {
        rows.push(
          ui.col(
            { w: "full", gap: 2 },
            scan.warnings.slice(0, 8).map((w, i) =>
              ui.text("! " + w, { key: "scan-warn-" + i, size: 10, color: "status-warning", wrap: true })
            )
          )
        );
      }

      const settings = scan.settings || {};
      rows.push(
        ui.text(
          "Nothing is permanently deleted: delete recommendations are quarantined to " +
            (settings.stateDir || ".workspace-cleanup") +
            "/archive/<runId>/ and can be rolled back. Ignore patterns: .cleanupignore" +
            (settings.ignoreFile ? " (loaded)" : "") +
            " · optional config: workspace-cleanup.config.json" +
            (settings.configFile ? " (loaded)" : "") +
            " · min age " +
            (settings.minAgeHours != null ? settings.minAgeHours : 24) +
            "h · threshold " +
            (settings.cleanlinessThreshold != null ? settings.cleanlinessThreshold : 80) +
            " · rules-only classification (no model task context in this host)",
          { size: 11, color: "text-weak", wrap: true }
        )
      );

      return ui.col({ w: "full", pad: 16, gap: 10, fill: "bg-base", scrollY: true }, rows.filter(Boolean));
    });
  }

  ctx.AddCommand({
    id: "open",
    title: "Workspace Cleanup: scan workspace",
    description: "Open the workspace cleanliness panel",
    slash: { name: "cleanup" },
    run: () => Layout.OpenPanel("main"),
  });

  ctx.AddPanel({
    id: "main",
    title: "Workspace Cleanup",
    description: "Review artifacts and similar files, then archive with rollback",
    order: 16,
    wide: true,
    width: 520,
    mobile: { title: "Cleanup", order: 51, kind: "tab" },
    onFocus: () => {
      if (state.phase) return;
      if (state.status === "idle") scanWorkspace();
      else if (state.root && state.root !== workspaceRoot()) scanWorkspace();
    },
    render: (view) => renderPanel(view),
  });
});
