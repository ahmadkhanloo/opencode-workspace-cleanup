const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// Workspace Cleanup — OpenCode Desktop port of dsh-workspace-hygiene.
//
// The window half only renders and collects clicks. Every scan, value
// classification, cleanliness score, plan, confirmed organization (recoverable
// archive) and restore is performed by ../scripts/workspace-cleanup.mjs, which
// wraps the vendored upstream engine (../engine/src, MIT).

const helperSources = require("./helper-sources.js");
let helperPacked = "";
try {
  helperPacked = require("./helper-packed.js");
} catch (_e) {
  helperPacked = "";
}
const NODE_CANDIDATES = ["node", "C:\\Program Files\\nodejs\\node.exe"];
const MAX_CANDIDATES_SHOWN = 60;
const MAX_PLAN_ENTRIES_SHOWN = 60;
// Fallback writer used when the runtime's data-file API refuses the write
// (for example when the plugin data quota is full). The gzip + base64 payload
// travels in chunks as command-line arguments so it stays under Windows'
// 32 KiB command-line and environment-block limits.
const HELPER_DIR = "node-helper-0.7.0";
const HELPER_ENTRY = "scripts/workspace-cleanup.mjs";
const HELPER_CHUNK = 18000;
const HELPER_WRITE_CHUNK = "const fs=require('fs'),p=require('path');const f=process.argv[1],c=process.argv[2],m=process.argv[3];fs.mkdirSync(p.dirname(f),{recursive:true});if(m==='w')fs.writeFileSync(f,c);else fs.appendFileSync(f,c);";
const HELPER_UNPACK = "const fs=require('fs'),p=require('path'),z=require('zlib');const d=JSON.parse(z.gunzipSync(Buffer.from(fs.readFileSync(process.argv[1],'utf8'),'base64')).toString('utf8'));const root=process.argv[2];for(const k of Object.keys(d)){const f=p.join(root,k);fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,d[k]);}fs.rmSync(process.argv[1],{force:true});";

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
  let helperDiag = { state: "unknown", path: "", error: "" };
  let repairing = false;
  function prepareHelper(options) {
    const preferNode = !!(options && options.preferNode);
    if (!helperReady) {
      helperReady = (async () => {
        const tempRoot = String(App.TempDir() || "").replace(/[\\/]+$/, "");
        const dataRoot = typeof App.PluginDataDir === "function" ? String(App.PluginDataDir() || "").replace(/[\\/]+$/, "") : "";
        const reasons = [];
        const entry = root => root + "/" + HELPER_DIR + "/" + HELPER_ENTRY;
        const viaRuntime = async (root, temp) => {
          try {
            for (const [filename, source] of Object.entries(helperSources)) {
              const result = await App.WriteDataFileAsync(HELPER_DIR + "/" + filename, source, { temp, createDirs: true });
              if (!result || !result.ok) {
                const detail = result && (result.error || result.message);
                reasons.push("runtime write " + filename + ": " + (detail ? String(detail) : "write was not confirmed"));
                return "";
              }
            }
            return entry(root);
          } catch (error) {
            reasons.push("runtime write: " + String((error && error.message) || error));
            return "";
          }
        };
        const nodeCall = async args => {
          for (const program of NODE_CANDIDATES) {
            try {
              const result = await Process.RunAsync({ program, args, timeout: 30 });
              if (result && !result.error && !result.timedOut && (result.code === 0 || result.code === undefined || result.ok === true)) return true;
              const detail = result && (result.error || result.stderr || ("exit " + result.code));
              reasons.push("node write: " + String(detail || "no result").trim().slice(0, 160));
            } catch (error) {
              reasons.push("node write: " + String((error && error.message) || error));
            }
          }
          return false;
        };
        const viaNode = async root => {
          if (!helperPacked) {
            reasons.push("node write: packed helper is unavailable");
            return "";
          }
          const base = root + "/" + HELPER_DIR;
          const payload = root + "/" + HELPER_DIR + ".payload";
          for (let i = 0, part = 0; i < helperPacked.length; i += HELPER_CHUNK, part += 1) {
            const ok = await nodeCall(["-e", HELPER_WRITE_CHUNK, payload, helperPacked.slice(i, i + HELPER_CHUNK), part === 0 ? "w" : "a"]);
            if (!ok) return "";
          }
          const ok = await nodeCall(["-e", HELPER_UNPACK, payload, base]);
          return ok ? entry(root) : "";
        };
        let path = "";
        let source = "";
        if (preferNode) {
          if (tempRoot) { path = await viaNode(tempRoot); if (path) source = "node"; }
          if (!path && tempRoot) { path = await viaRuntime(tempRoot, true); if (path) source = "runtime"; }
        } else {
          if (tempRoot) { path = await viaRuntime(tempRoot, true); if (path) source = "runtime"; }
          if (!path && tempRoot) { path = await viaNode(tempRoot); if (path) source = "node"; }
        }
        if (!path && dataRoot) {
          path = await viaRuntime(dataRoot, false); if (path) source = "runtime";
          if (!path) { path = await viaNode(dataRoot); if (path) source = "node"; }
        }
        if (!path) throw new Error("Could not prepare the workspace cleanup helper: " + reasons.join("; "));
        helperDiag = { state: source, path, error: "" };
        return path;
      })().catch(error => {
        helperDiag = { state: "error", path: "", error: String((error && error.message) || error) };
        helperReady = undefined;
        throw error;
      });
    }
    return helperReady;
  }
  async function repairHelper() {
    if (repairing || state.phase || state.plan) return;
    repairing = true;
    helperDiag = { state: "repairing", path: helperDiag.path, error: "" };
    changed.Fire();
    try {
      helperReady = undefined;
      await prepareHelper({ preferNode: true });
      state = { ...state, actionError: "", actionNote: "" };
      repairing = false;
      scanWorkspace();
    } catch (error) {
      helperDiag = { state: "error", path: "", error: String((error && error.message) || error) };
      repairing = false;
      changed.Fire();
    }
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
          root,
          scan: data,
          error: "",
        };
        changed.Fire();
        const model = fileReview();
        model.selected.clear();
        model.restore.clear();
        invalidateReview(model);
        if (model.section === "similar") findSimilar();
        else if (model.views[model.section]) reviewTask(loadReview);
        loadStatus(root);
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
        const kept = encodeURIComponent(JSON.stringify([...fileReview().decisions.values()].filter(item =>
          item.action === "retain" && Number.isFinite(item.size) && Number.isFinite(item.modified))));
        if (!pair && kept.length + encodeURIComponent(JSON.stringify(excluded)).length > 18000) throw new Error("Too many exclusions for one plan. Review a smaller workspace.");
        const { data } = await runCli(["plan", "--root", root, "--json", "--limit", "50000",
          ...(pair ? ["--pair", encodeURIComponent(JSON.stringify(pair))]
            : ["--exclude", encodeURIComponent(JSON.stringify(excluded)), "--kept", kept])], 300);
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
        const model = fileReview();
        for (const id of ["files", "overview"]) { model.views[id].page = null; model.views[id].offset = 0; }
        model.diffPair = null;
      } catch (error) {
        state = { ...state, actionError: String(error.message || error), similar: null };
      } finally {
        state = { ...state, phase: "" };
        changed.Fire();
      }
    });
  }

  const reviewStore = Store ? Store.Value("workspaceFileDecisions", {}) : null;
  let review = {};
  const requestArg = value => encodeURIComponent(JSON.stringify(value));
  const resultPageSize = 12;
  const reviewTabs = [
    { id: "overview", label: "Overview" },
    { id: "files", label: "All files" },
    { id: "similar", label: "Similar" },
    { id: "archive", label: "Archive" },
  ];

  function fileReview() {
    if (review.root !== state.root) {
      const records = reviewStore?.Get() || {};
      review = {
        root: state.root, section: "overview", selected: new Map(), fileFilter: "files", selectionOpen: false,
        views: { overview: { offset: 0 }, files: { offset: 0 }, archive: { offset: 0 } },
        decisions: new Map(records[state.root] || []), restore: new Map(),
      };
    }
    return review;
  }

  function saveDecisions(model) {
    if (!reviewStore) return;
    reviewStore.Set({ ...reviewStore.Get(), [model.root]: [...model.decisions] });
  }

  function reviewTask(work) {
    const model = fileReview();
    if (state.phase || state.plan || workspaceRoot() !== model.root) return;
    model.error = "";
    model.note = "";
    state = { ...state, phase: "file-review" };
    changed.Fire();
    task.defer(async () => {
      const call = async (command, args = []) => {
        if (workspaceRoot() !== model.root) throw new Error("Workspace changed. Open the review again.");
        const { data } = await runCli([command, "--root", model.root, "--json", ...args], 180);
        if (!data.ok && !(command === "apply" && data.runId && Array.isArray(data.errors))) {
          throw new Error(data.error || data.message || "Workspace review failed");
        }
        return data;
      };
      try {
        await work(call, model);
      } catch (error) {
        model.error = String(error.message || error);
      } finally {
        state = { ...state, phase: "" };
        changed.Fire();
      }
    });
  }

  function invalidateReview(model) {
    for (const view of Object.values(model.views)) { view.page = null; view.offset = 0; }
    model.diff = null;
    model.diffPair = null;
  }

  async function loadReview(call, model, section = model.section) {
    const view = model.views[section];
    if (!view) return;
    const limit = section === "overview" ? 40 : resultPageSize;
    const args = ["--offset", String(view.offset), "--limit", String(limit)];
    const archive = section === "archive";
    if (!archive) {
      args.push("--request", requestArg({ section: section === "overview" ? "attention" : model.fileFilter, compare: section !== "overview" }));
    }
    view.page = await call(archive ? "archives" : "inventory", args);
    view.page.nextOffset = view.offset + view.page.files.length;
    if (view.offset && view.offset >= view.page.total) {
      view.offset = Math.max(0, Math.floor((view.page.total - 1) / resultPageSize) * resultPageSize);
      await loadReview(call, model, section);
    }
  }

  function switchReviewSection(section) {
    const model = fileReview();
    if (state.phase || state.plan || model.confirmation || !reviewTabs.some(tab => tab.id === section)) return;
    model.section = section;
    model.diffPair = null;
    model.diff = null;
    model.error = "";
    model.note = "";
    if (section === "similar" && !state.similar) findSimilar();
    else if (model.views[section] && !model.views[section].page) reviewTask(loadReview);
    else changed.Fire();
  }

  async function refreshAfterActions(call, model) {
    const refreshMatches = model.section === "similar";
    invalidateReview(model);
    state = { ...state, scan: null, similar: null, similarPage: 0 };
    try {
      const scan = await call("scan", ["--limit", "500"]);
      state = { ...state, scan, error: "" };
      if (refreshMatches) {
        const similar = await call("similar", ["--limit", "200"]);
        state = { ...state, similar };
      }
      await loadReview(call, model);
    } catch (error) {
      model.error = [model.error, "Refresh failed: " + error.message].filter(Boolean).join("\n");
      if (!state.scan) state = { ...state, error: model.error };
    }
    await loadStatus(model.root);
  }

  function openComparison(match, offset = 0) {
    reviewTask(async (call, model) => {
      model.diff = null;
      model.diffPair = match;
      model.diffSection = model.section;
      if (match.kind === "identical") {
        model.diff = { total: 0, changes: [] };
        return;
      }
      model.diff = await call("diff", ["--request", requestArg({ left: match.left, right: match.right }),
        "--offset", String(offset)]);
    });
  }

  function reviewButton(text, onPress, extra = {}) {
    return ui.button({ text, onPress, size: "small", variant: "outline", disabled: !!state.phase || !!state.plan, ...extra });
  }

  function reviewText(text, extra = {}) {
    return ui.text(text, { size: 12, wrap: true, ...extra });
  }

  function reviewSurface(children, extra = {}) {
    return ui.col({
      w: "full", gap: 10, pad: 12, radius: 12, fill: "surface-1",
      border: "border-weak", borderWidth: 1, ...extra,
    }, children);
  }

  function helperBadgeInfo() {
    if (helperDiag.state === "error") return { text: "Needs repair", variant: "danger" };
    if (helperDiag.state === "node") return { text: "Node fallback", variant: "warning" };
    if (helperDiag.state === "runtime") return { text: "Ready", variant: "success" };
    if (helperDiag.state === "repairing") return { text: "Repairing", variant: "accent" };
    return { text: "Not checked", variant: "neutral" };
  }

  function renderTroubleshooting() {
    const info = helperBadgeInfo();
    const detail =
      helperDiag.state === "node" ? "The runtime refused to write the helper files (for example because the plugin data quota is full), so they were written directly with Node."
        : helperDiag.state === "runtime" ? "The helper files are written by the runtime."
          : helperDiag.state === "repairing" ? "Rewriting the helper files…"
            : helperDiag.state === "error" ? "The helper could not be prepared. Repair helper rewrites it directly with Node and retries the scan."
              : "The helper has not been prepared yet.";
    return reviewSurface([
      ui.row({ w: "full", wrap: true, align: "center", justify: "between", gap: 8 }, [
        reviewText("Troubleshooting & repair", { weight: "semibold", size: 13, grow: 1 }),
        badge(info.text, info.variant),
      ]),
      reviewText(detail, { color: "text-weak" }),
      helperDiag.path ? reviewText(helperDiag.path, { color: "text-weak", size: 11, mono: true, selectable: true }) : null,
      helperDiag.error ? reviewText(helperDiag.error, { color: "status-danger", selectable: true }) : null,
      ui.row({ wrap: true, gap: 8 }, [
        reviewButton(repairing ? "Repairing…" : "Repair helper", () => repairHelper(), {
          variant: "outline", loading: repairing, disabled: repairing || !!state.phase || !!state.plan, label: "Repair helper files",
        }),
      ]),
    ].filter(Boolean));
  }

  function comparisonRows(model) {
    const pair = model.diffPair;
    const diff = model.diff;
    const heading = similarityLabel(pair);
    const version = versionLabel(pair.evidence);
    const line = change => reviewText((change.side === "left" ? "− " : "+ ") + change.line + " " + change.text,
      { mono: true, selectable: true, color: change.side === "left" ? "status-danger" : "status-success" });
    const pane = side => {
      const file = pair[side];
      const changes = (diff?.changes || []).filter(change => change.side === side);
      return reviewSurface([
        reviewText(pair.evidence?.older === file.path ? (pair.evidence.probable ? "Possibly older" : "Older version")
          : pair.evidence?.older && !pair.evidence.probable ? "Newer version" : side === "left" ? "Left file" : "Right file",
          { weight: "semibold", color: side === "left" ? "status-danger" : "status-success" }),
        reviewText(file.path, { weight: "semibold", selectable: true }),
        reviewText(I18n.Date(file.modified, "dateTime") + " · " + fmtBytes(file.size), { color: "text-weak" }),
        ...(changes.length ? [ui.col({ w: "full", gap: 5, pad: 8, radius: 6, fill: "bg-base" }, changes.map(line))] : []),
      ], { w: 310, maxW: "full", grow: 1, align: "start" });
    };
    return [
      ui.row({ w: "full", wrap: true, gap: 8, align: "center" }, [
        reviewButton(model.diffSection === "similar" ? "← Back to matches" : "← Back to " + reviewTabs.find(tab => tab.id === model.diffSection).label, () => {
          model.diff = null;
          model.diffPair = null;
          model.error = "";
          changed.Fire();
        }),
        reviewText("Content diff", { size: 16, weight: "semibold", grow: 1 }),
        badge(heading, "accent"),
      ]),
      version ? reviewText(version, { color: "text-weak" }) : null,
      ui.row({ w: "full", wrap: true, gap: 10 }, [pane("left"), pane("right")]),
      diff?.total === 0 ? reviewText(pair.kind === "identical" ? "File contents are identical." : "No line differences.") : null,
      diff?.total ? ui.row({ wrap: true, gap: 8 }, [
        reviewButton("Previous differences", () => openComparison(pair, diff.offset - 24), { disabled: !!state.phase || diff.offset === 0 }),
        reviewText((diff.offset + 1) + "–" + (diff.offset + diff.changes.length) + " of " + diff.total + " changed lines"),
        reviewButton("Next differences", () => openComparison(pair, diff.offset + 24), { disabled: !!state.phase || diff.offset + 24 >= diff.total }),
      ]) : null,
    ].filter(Boolean);
  }

  function previewFileActions(action, file) {
    reviewTask(async (call, model) => {
      const selection = (file ? [file] : [...model.selected.values()]).map(item => ({
        path: item.path, size: item.size, modified: item.modified, action,
      }));
      if (!selection.length) return;
      const encoded = requestArg(selection);
      if (encoded.length > 20000) throw new Error("Selection is too large for one Windows command. Review a smaller group.");
      const plan = await call("plan", ["--request", encoded]);
      model.confirmation = { plan };
    });
  }

  function applyFileActions() {
    reviewTask(async (call, model) => {
      const plan = model.confirmation.plan;
      try {
        const run = await call("apply", ["--plan", plan.planId, "--token", plan.token, "--confirm"]);
        for (const entry of run.entries || []) {
          if (["recycled", "quarantined"].includes(entry.status)) {
            model.decisions.delete(entry.relativePath);
            model.selected.delete(entry.relativePath);
          }
        }
        saveDecisions(model);
        model.note = (run.counts.quarantined || 0) + " archived · " + (run.counts.recycled || 0) + " sent to Recycle Bin.";
        model.error = (run.errors || []).map(error => error.relativePath + " · " + error.message).join("\n");
        await refreshAfterActions(call, model);
      } finally {
        model.confirmation = null;
      }
    });
  }

  function applyRestore() {
    reviewTask(async (call, model) => {
      const groups = new Map();
      for (const [key, file] of model.confirmation.restore) {
        if (!groups.has(file.runId)) groups.set(file.runId, []);
        groups.get(file.runId).push({ key, file });
      }
      const errors = [];
      let restored = 0;
      for (const [runId, entries] of groups) {
        try {
          const encoded = requestArg(entries.map(({ file }) => file.path));
          if (encoded.length > 20000) throw new Error("Restore selection is too large. Choose a smaller group.");
          const result = await call("restore", ["--run", runId, "--confirm", "--request", encoded]);
          restored += result.restored || 0;
          const problems = [...(result.conflicts || []), ...(result.errors || [])];
          const failed = new Set(problems.map(item => item.relativePath));
          errors.push(...problems.map(item => item.relativePath + " · " + (item.message || item.code)));
          entries.filter(({ file }) => !failed.has(file.path)).forEach(({ key }) => model.restore.delete(key));
        } catch (error) {
          errors.push(runId + " · " + error.message);
        }
      }
      model.confirmation = null;
      model.note = restored + " restored.";
      model.error = errors.join("\n");
      await refreshAfterActions(call, model);
    });
  }

  function isKept(model, file) {
    const decision = model.decisions.get(file.path);
    return decision?.action === "retain" && Number.isFinite(decision.size) && Number.isFinite(decision.modified)
      && decision.size === file.size && decision.modified === file.modified;
  }

  function toggleKeep(model, file) {
    if (!reviewStore) { model.error = "Cannot save decisions: plugin storage is unavailable."; changed.Fire(); return; }
    model.error = "";
    if (isKept(model, file)) model.decisions.delete(file.path);
    else model.decisions.set(file.path, { path: file.path, size: file.size, modified: file.modified, action: "retain" });
    model.selected.delete(file.path);
    saveDecisions(model);
    changed.Fire();
  }

  function showRestoreConfirmation(model, selection) {
    model.error = "";
    model.note = "";
    model.confirmation = { restore: new Map(selection) };
    changed.Fire();
  }

  function actionButton(text, tone, onPress, label) {
    return ui.row({ radius: 6, border: tone, borderWidth: 1 }, [
      reviewButton(text, onPress, { label }),
    ]);
  }

  function selectButton(selection, key, file, disabled = false) {
    const checked = selection.has(key);
    return reviewButton(checked ? "☑" : "☐", () => {
      if (checked) selection.delete(key);
      else selection.set(key, file);
      changed.Fire();
    }, {
      disabled: disabled || !!state.phase || !!state.plan,
      label: (checked ? "Deselect " : "Select ") + file.path,
      variant: checked ? "primary" : "outline",
    });
  }

  function fileName(file, metadata, status) {
    const parts = file.path.split(/[\\/]/);
    const name = parts.pop();
    const folder = parts.join("/");
    return ui.col({ minW: 145, grow: 1, gap: 2 }, [
      ui.row({ wrap: true, gap: 6, align: "center" }, [
        reviewText(name, { selectable: true, weight: "semibold", size: 13 }),
        ...(status ? [badge(status, status === "Similar" ? "accent" : "warning")] : []),
      ]),
      reviewText([folder, metadata].filter(Boolean).join(" · "), { color: "text-weak", size: 11 }),
    ]);
  }

  function fileRow(model, file, match = file.match, key = file.path, showCompare = true) {
    const kept = isKept(model, file);
    const protectedFile = file.readOnly || file.status?.includes("Protected");
    const status = ["Needs review", "Older version", "Possibly older", "Identical", "Similar", "Protected"]
      .find(value => file.status?.includes(value));
    const actions = [
      actionButton(kept ? "Undo keep" : "Keep", "status-success", () => toggleKeep(model, file), "Keep " + file.path),
    ];
    if (showCompare && match) actions.push(reviewButton("Compare", () => openComparison(match)));
    if (!protectedFile && !kept) {
      actions.push(
        actionButton("Move to archive", "status-info", () => previewFileActions("archive", file), "Move to archive " + file.path),
        actionButton("Recycle bin", "status-danger", () => previewFileActions("delete", file), "Move to recycle bin " + file.path),
      );
    }
    return ui.row({ key, w: "full", wrap: true, gap: 8, align: "center", py: 9, px: 6 }, [
      ui.row({ grow: 1, minW: 180, gap: 8, align: "center" }, [
        selectButton(model.selected, file.path, file, protectedFile || kept),
        fileName(file, fmtBytes(file.size) + " · " + I18n.Date(file.modified, "dateTime"), status),
      ]),
      file.reason ? reviewText(file.reason, { w: "full", color: "text-weak" }) : null,
      ui.row({ wrap: true, gap: 6, align: "center" }, actions),
    ].filter(Boolean));
  }

  function archiveRow(model, file) {
    const key = JSON.stringify([file.runId, file.path]);
    return ui.row({ key, w: "full", wrap: true, align: "center", gap: 8, py: 9, px: 6 }, [
      selectButton(model.restore, key, file),
      fileName(file, file.runId),
      actionButton("Restore", "status-success", () => showRestoreConfirmation(model, [[key, file]]), "Restore " + file.path),
    ]);
  }

  function reviewRows(model) {
    const files = model.section !== "archive";
    const view = model.views[model.section];
    const page = view.page;
    const pageBy = amount => reviewTask(async (call, current) => {
      view.offset += amount * resultPageSize;
      await loadReview(call, current);
    });
    if (!page) return state.phase ? [] : [reviewButton("Load " + (files ? "files" : "archive"), () => reviewTask(loadReview))];
    return [
      ui.row({ w: "full", wrap: true, align: "center", gap: 8 }, [
        reviewText(reviewTabs.find(tab => tab.id === model.section)?.label || "Files", { size: 17, weight: "semibold" }),
        badge(fmtNum(page.total) + (page.total === 1 ? " file" : " files"), "subtle"),
        ...(page.limited ? [badge("Limited scan", "warning")] : []),
      ]),
      ...(files && model.section === "files" ? [ui.segmented({
        key: "files-filter", w: "full", showLabels: true, value: model.fileFilter,
        items: [{ id: "files", label: "All" }, { id: "older", label: "Older versions" }, { id: "review", label: "Needs review" }],
        onChange: ev => { if (!ev?.value || state.phase) return; model.fileFilter = ev.value; view.offset = 0; view.page = null; reviewTask(loadReview); },
      })] : []),
      ...(page.files.length ? [
        reviewSurface(
          page.files.flatMap((file, index) => [
            ...(index ? [ui.divider({ w: "full", color: "border-weak" })] : []),
            files ? fileRow(model, file) : archiveRow(model, file),
          ]), { gap: 0, pad: 6 }),
      ] : [
        reviewText(files && model.section !== "files" ? "No files in this view."
          : files ? "No files to review." : "No files in the archive.", { color: "text-weak" }),
      ]),
      ...(page.total > resultPageSize ? [ui.row({ wrap: true, align: "center", gap: 8 }, [
        reviewButton("Previous", () => pageBy(-1), { disabled: !!state.phase || !view.offset }),
        reviewText((view.offset + 1) + "–" + (view.offset + page.files.length) + " of " + page.total),
        reviewButton("Next", () => pageBy(1), { disabled: !!state.phase || view.offset + resultPageSize >= page.total }),
      ])] : []),
    ];
  }

  function selectionBar(model) {
    const archive = model.section === "archive";
    const selection = archive ? model.restore : model.selected;
    const count = selection.size;
    if (!count) return null;
    const bulkKeep = () => {
      if (!reviewStore) { model.error = "Cannot save decisions: plugin storage is unavailable."; changed.Fire(); return; }
      model.error = "";
      for (const file of model.selected.values()) {
        model.decisions.set(file.path, { path: file.path, size: file.size, modified: file.modified, action: "retain" });
      }
      model.selected.clear(); saveDecisions(model); changed.Fire();
    };
    return ui.col({ w: "full", gap: 8, pad: 10, radius: 10, fill: "surface-2", border: "border-weak", borderWidth: 1 }, [
      ui.row({ w: "full", wrap: true, align: "center", gap: 6 }, [
        reviewButton(count + " selected " + (model.selectionOpen ? "▴" : "▾"), () => { model.selectionOpen = !model.selectionOpen; changed.Fire(); }),
        reviewButton("Clear", () => { selection.clear(); model.selectionOpen = false; changed.Fire(); }),
        ...(archive ? [reviewButton("Restore selected", () => showRestoreConfirmation(model, model.restore))] : [
          reviewButton("Keep selected", bulkKeep),
          reviewButton("Archive selected", () => previewFileActions("archive")),
          reviewButton("Recycle selected", () => previewFileActions("delete")),
        ]),
      ]),
      ...(model.selectionOpen ? [ui.col({ w: "full", maxH: 180, scrollY: true, gap: 4 }, [...selection.entries()].map(([key, file]) =>
        ui.row({ key: "selected-" + key, w: "full", gap: 6, align: "center" }, [
          reviewText(file.path, { grow: 1, selectable: true }),
          reviewButton("Remove", () => { selection.delete(key); changed.Fire(); }, { label: "Remove from selection " + file.path }),
        ])))] : []),
    ]);
  }

  function workspaceReview(model) {
    let rows;
    if (model.confirmation) {
      const { plan, restore } = model.confirmation;
      rows = [
        reviewText((plan ? "Confirm file actions" : "Confirm restore") + " (" + (plan ? plan.entries.length : restore.size) + ")",
          { weight: "semibold", size: 14 }),
        ui.col({ w: "full", gap: 8, pad: 10, radius: 8, fill: "surface-1" },
          plan ? plan.entries.map(entry => reviewText(entry.relativePath + " → " +
            (entry.action === "delete" ? "Windows Recycle Bin" : plan.archiveRoot), { selectable: true }))
            : [...restore.values()].map(entry => reviewText(entry.archivedPath + " → " + entry.path, { selectable: true }))),
        ui.row({ wrap: true, gap: 8 }, [
          reviewButton("Cancel", () => { model.confirmation = null; changed.Fire(); }),
          reviewButton(plan
            ? (plan.entries[0].action === "delete" ? "Send to Recycle Bin" : "Confirm archive")
            : restore.size === 1 ? "Restore file" : "Restore selected files",
            plan ? applyFileActions : applyRestore, { variant: "primary" }),
        ]),
      ];
    } else if (model.diffPair && model.diffSection === model.section) {
      rows = comparisonRows(model);
    } else if (model.section === "similar") {
      rows = similarFiles(model);
    } else {
      rows = reviewRows(model);
    }
    return ui.col({ w: "full", gap: 8 }, [
      ...(state.phase === "file-review" ? [reviewText("Working…", { color: "text-weak" })] : []),
      ...(model.note ? [reviewText(model.note, { color: "status-success" })] : []),
      ...(model.error ? [reviewText(model.error, { color: "status-danger", selectable: true })] : []),
      ...rows,
    ]);
  }

  function similarityLabel(match) {
    return match.kind === "identical" ? "100% · Identical" : Math.floor(match.similarity * 100) + "% similar";
  }

  function versionLabel(version) {
    if (version?.conflict) return "Needs review · date and filename version disagree";
    if (version?.older) return (version.probable ? "Possibly older · " : "Older version · ") + version.older;
    return "";
  }

  function similarFiles(model) {
    const results = state.similar;
    const start = state.similarPage * 5;
    const changePage = offset => {
      state = { ...state, similarPage: state.similarPage + offset };
      changed.Fire();
    };
    return [
      ui.row({ w: "full", wrap: true, align: "center", gap: 8 }, [
        reviewText("Similar", { size: 17, weight: "semibold" }),
        reviewText(results ? results.count + (results.count === 1 ? " match" : " matches") +
          " · " + results.checked + " checked" + (results.bounded ? " · limited scan" : "")
          : "Find identical and similar files", { color: "text-weak", grow: 1 }),
        reviewButton(state.phase === "similar" ? "Comparing…" : results ? "Refresh matches" : "Find matches",
          findSimilar, { variant: results ? "outline" : "primary" }),
      ]),
      ...(results?.count === 0 ? [reviewText("No similar files found.", { color: "text-weak" })] : []),
      ...(results?.matches || []).slice(start, start + 5).map(match => {
        const key = JSON.stringify([match.left.path, match.right.path]);
        const version = versionLabel(match.evidence);
        return reviewSurface([
          ui.row({ w: "full", wrap: true, align: "center", justify: "between", gap: 6 }, [
            badge(similarityLabel(match), "success"),
            reviewButton("Open diff", () => openComparison(match), { variant: "primary" }),
          ]),
          ...(version ? [reviewText(version, { color: "text-weak" })] : []),
          fileRow(model, match.left, match, key + ":left", false),
          ui.divider({ w: "full", color: "border-weak" }),
          fileRow(model, match.right, match, key + ":right", false),
        ], { key });
      }),
      ...(results?.matches.length > 5 ? [ui.row({ gap: 8, align: "center" }, [
        reviewButton("Previous", () => changePage(-1), { disabled: !!state.phase || start === 0 }),
        reviewText((state.similarPage + 1) + " / " + Math.ceil(results.matches.length / 5)),
        reviewButton("Next", () => changePage(1), { disabled: !!state.phase || start + 5 >= results.matches.length }),
      ])] : []),
    ];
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

  function archiveEstimate(scan) {
    const total = scan.totalBytes || 0;
    const eligible = scan.eligibleBytes || 0;
    return reviewSurface([
      ui.row({ w: "full", wrap: true, align: "center", gap: 8 }, [
        reviewText("Estimated archive  " + fmtBytes(eligible), { weight: "semibold", grow: 1 }),
        reviewText("of " + fmtBytes(total) + " scanned", { color: "text-weak" }),
      ]),
      ui.progressBar({ value: Math.min(eligible, total), max: total || 1, tone: "accent", height: 6 }),
    ], { gap: 6, pad: 10 });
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
      helperDiag.state,
      helperDiag.error ? "he" : "",
      repairing ? "hr" : "",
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
      rows.push(reviewSurface([
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text("Workspace Cleanup", { size: 20, weight: "bold", color: "text-strong", grow: 1 }),
          ui.iconButton({
            icon: "refresh", label: "Rescan workspace",
            disabled: !!state.phase || !!state.plan || !!fileReview().confirmation,
            onPress: () => scanWorkspace(),
          }),
        ]),
        ...(state.root ? [reviewText(state.root, { size: 11, color: "text-weak", selectable: true })] : []),
      ], { pad: 10, gap: 4, fill: "bg-base", borderWidth: 0 }));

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
        if (state.error || helperDiag.state === "error" || helperDiag.state === "node") {
          rows.push(renderTroubleshooting());
        }
        return ui.col({ w: "full", h: "full", pad: 16, gap: 12, fill: "bg-base", scrollY: true }, rows.filter(Boolean));
      }

      const model = fileReview();
      rows.push(ui.tabs({
        key: "cleanup-tabs", w: "full", variant: "pill", size: "small", value: model.section,
        items: reviewTabs,
        onChange: ev => switchReviewSection(ev?.value),
      }));
      const actions = !state.plan && !model.confirmation ? selectionBar(model) : null;
      if (state.plan || state.actionError || state.actionNote) {
        if (state.plan) rows.push(renderPlanSection(scan));
        else {
          if (state.actionError) rows.push(reviewText(state.actionError, { color: "status-danger" }));
          if (state.actionNote) rows.push(reviewText(state.actionNote, { color: "status-success" }));
        }
      }
      if (!state.plan) {
        if (model.confirmation) rows.push(workspaceReview(model));
        else if (model.section === "overview") rows.push(renderScanDetails(scan));
        else {
          rows.push(workspaceReview(model));
          if (model.section === "archive" && !model.confirmation) rows.push(renderHistory());
        }
      }
      return ui.col({ w: "full", h: "full", pad: 12, gap: 8, fill: "bg-base" }, [
        ui.col({ w: "full", grow: 1, minH: 0, gap: 10, scrollY: true }, rows.filter(Boolean)),
        ...(actions ? [actions] : []),
      ]);
    });
  }

  function renderScanDetails(scan) {
    const model = fileReview();
    const view = model.views.overview;
    const page = view.page;
    const visible = (page?.files || []).filter(file => !isKept(model, file));
    const rows = [
      reviewSurface([renderScoreSection(scan)]),
      ...(scan.truncated || scan.score?.complete === false || page?.limited
        ? [reviewText("Scan is incomplete: some files may be missing. Review scan limits in Advanced.", { color: "status-warning" })] : []),
      ui.row({ w: "full", wrap: true, gap: 6, align: "center" }, [
        ui.text("Needs attention", { size: 16, weight: "semibold", grow: 1 }),
        ...(page ? [badge(fmtNum(page.total) + " found", "neutral")] : []),
      ]),
      reviewText("Cleanup suggestions and uncertain files. Review each reason before deciding.", { color: "text-weak" }),
      reviewText("Kept files return for review if their size or modified time changes.", { color: "text-weak", size: 11 }),
      ...(model.error ? [reviewText(model.error, { color: "status-danger" })] : []),
      ...(model.note ? [reviewText(model.note, { color: "status-success" })] : []),
      ...(!page ? [reviewText(state.phase ? "Loading files…" : "File list not loaded.", { color: "text-weak" }),
        ...(!state.phase ? [reviewButton("Load files", () => reviewTask(loadReview))] : [])] : []),
      ...(page ? visible.map(file => reviewSurface([fileRow(model, file)], { key: "attention-" + file.path, gap: 2, pad: 6 })) : []),
      ...(page && !visible.length ? [reviewText(page.total ? "No unkept files on this page." : "No files need attention in this scan.", { color: "text-weak" })] : []),
      ...(page && page.nextOffset < page.total ? [ui.row({ gap: 8, align: "center", wrap: true }, [
        reviewText(page.files.length + " of " + page.total + " found loaded"),
        reviewButton("Load more", () => reviewTask(async (call, current) => {
          const previous = view.page.files;
          view.offset = view.page.nextOffset;
          await loadReview(call, current, "overview");
          const existing = new Set(previous.map(file => file.path));
          if (view.page.nextOffset <= view.offset) throw new Error("The file list changed while loading. Rescan and try again.");
          view.page.files = previous.concat(view.page.files.filter(file => !existing.has(file.path)));
        }), { disabled: !!state.phase }),
      ])] : []),
      ui.collapsible({ key: "cleanup-advanced", title: "Advanced", open: !!state.sections.advanced,
        onToggle: ev => toggleSection("advanced", !!ev.open) }, [ui.col({ w: "full", gap: 10, pad: 8 }, [
          archiveEstimate(scan), renderPlanSection(scan), renderModeSection(scan),
          ...(scan.largest?.length ? [ui.collapsible({ key: "cleanup-largest", title: "Largest candidates", open: !!state.sections.largest,
            onToggle: ev => toggleSection("largest", !!ev.open) },
            scan.largest.map(file => reviewText(fmtBytes(file.size) + " · " + file.relativePath, { color: "text-weak" })))] : []),
          ...((scan.coverage?.excludedPrefixes || []).length ? [ui.collapsible({ key: "cleanup-excluded", title: "Excluded paths", open: !!state.sections.excluded,
            onToggle: ev => toggleSection("excluded", !!ev.open) },
            scan.coverage.excludedPrefixes.slice(0, 60).map(path => reviewText(path, { color: "text-weak" })))] : []),
        ].filter(Boolean))]),
      ui.collapsible({ key: "cleanup-repair", title: "Troubleshooting & repair", open: !!state.sections.repair,
        onToggle: ev => toggleSection("repair", !!ev.open) }, [ui.col({ w: "full", gap: 8, pad: 8 }, [
          renderTroubleshooting(),
        ])]),
      ...(scan.warnings || []).slice(0, 8).map(warning => reviewText(warning, { color: "status-warning" })),
    ];
    return ui.col({ w: "full", gap: 10 }, rows.filter(Boolean));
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
