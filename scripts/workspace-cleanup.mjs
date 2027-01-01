#!/usr/bin/env node
// Workspace Cleanup — OpenCode Desktop port of dsh-workspace-hygiene (MIT).
//
// The classification, ignore rules, cleanliness score, hash-bound expiring
// plans, recoverable archive and restore journal all come from the vendored
// upstream engine at ../engine/src.
//
//   node workspace-cleanup.mjs scan    [--root DIR] [--json] [--limit N]
//   node workspace-cleanup.mjs plan    [--root DIR] [--json] [--include-review] [--include-retain]
//   node workspace-cleanup.mjs apply   [--root DIR] --plan ID --token TOKEN [--json]
//   node workspace-cleanup.mjs restore [--root DIR] --run ID [--json]
//   node workspace-cleanup.mjs status  [--root DIR] [--json]
//   node workspace-cleanup.mjs explain [--root DIR] --path REL [--json]
//
// Optional per-workspace config: <root>/workspace-cleanup.config.json
// Optional ignore file:          <root>/.cleanupignore
//
// Nothing is ever permanently deleted. "delete" recommendations are
// quarantined into <root>/.workspace-cleanup/archive/<runId>/ and can be restored.

import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(HERE, "..", "engine", "src");
const exec = promisify(execFile);

async function recycleFile(file) {
  if (process.platform !== "win32") throw new Error("System Recycle Bin is supported on Windows.");
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await exec(shell, ["-NoProfile", "-NonInteractive", "-STA", "-File", path.join(HERE, "workspace-recycle.ps1")], {
    env: { ...process.env, WORKSPACE_CLEANUP_RECYCLE_PATH: file },
    windowsHide: true,
    timeout: 45000,
  });
}

function request(opts) {
  return JSON.parse(decodeURIComponent(opts.request ?? "null"));
}

const engineUrl = (name) => pathToFileURL(path.join(ENGINE, name)).href;

// OpenCode-port defaults on top of the upstream resolveConfig() defaults.
// The metadata catalog (workspace-artifacts/) is off by default so scanning
// never litters a workspace with one JSON file per cataloged entry; enable it
// in workspace-cleanup.config.json if you want the DSH metadata catalog.
const PORT_DEFAULTS = {
  catalogEnabled: false,
  writeReports: false,
  autoScan: false,
  maxScanFiles: 50000,
};

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--verify") opts.verify = true;
    else if (a === "--confirm") opts.confirm = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--include-medium") opts.includeMedium = true;
    else if (a === "--include-retain") opts.includeRetain = true;
    else if (a === "--include-review") opts.includeReview = true;
    else if (a === "--organize") opts.organize = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("Missing value for --" + key);
      opts[key] = next;
      i++;
    } else opts._.push(a);
  }
  return opts;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw new Error("Cannot read " + file + ": " + (e && e.message ? e.message : String(e)));
  }
}

function portConfig(root, opts) {
  const explicit = opts.config ? path.resolve(String(opts.config)) : null;
  const legacy = path.join(root, "workspace-hygiene.config.json");
  const current = path.join(root, "workspace-cleanup.config.json");
  const workspaceConfig = explicit || (fs.existsSync(current) ? current : legacy);
  const user = readJsonFile(workspaceConfig) || {};
  if (typeof user !== "object" || Array.isArray(user)) throw new Error("workspace-cleanup.config.json must be a JSON object");
  // Workspace settings cannot opt the Desktop port into irreversible deletion.
  return {
    ...PORT_DEFAULTS, ...user, workspaceRoot: root, autonomousMode: false, allowDelete: false,
    stateDir: user.stateDir ?? (fs.existsSync(path.join(root, ".dsh-hygiene")) ? ".dsh-hygiene" : ".workspace-cleanup"),
    protectedNames: [...(user.protectedNames || []), "workspace-cleanup.config.json", "workspace-hygiene.config.json", ".cleanupignore"],
    valuePolicy: { ...user.valuePolicy, allowDelete: false },
  };
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

function scoreLabel(score) {
  if (score >= 90) return "Clean";
  if (score >= 80) return "Mostly clean";
  if (score >= 50) return "Needs tidying";
  return "Cluttered";
}

function slimCandidate(c) {
  const org = c.organization || {};
  return {
    relativePath: c.relativePath,
    directory: c.directory,
    name: c.name,
    purpose: c.purpose,
    size: c.size,
    ageHours: c.ageHours,
    confidence: c.confidence,
    score: c.score,
    reasons: c.reasons || [],
    valueScore: c.valueScore,
    valueClass: c.valueClass,
    recommendation: c.recommendation,
    action: c.action,
    execution: c.execution,
    decisionSource: c.decisionSource,
    valueReasons: c.valueReasons || [],
    suggestedPath: org.suggestedPath || null,
    suggestedSourcePath: org.suggestedSourcePath || null,
    suggestedName: org.suggestedName || null,
  };
}

function slimPlan(plan, limit) {
  return {
    ok: true,
    schemaVersion: plan.schemaVersion,
    planId: plan.planId,
    token: plan.token,
    tokenHint: plan.tokenHint,
    root: plan.root,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    status: plan.status,
    candidateCount: plan.candidateCount,
    selectedCount: plan.selectedCount,
    selectedBytes: plan.selectedBytes,
    skippedCount: plan.skippedCount,
    actionCounts: plan.actionCounts,
    organization: plan.organization,
    valuePolicy: plan.valuePolicy,
    warnings: plan.warnings || [],
    entries: (plan.entries || []).slice(0, limit).map((e) => {
      const org = e.organization || {};
      return {
        relativePath: e.relativePath,
        size: e.size,
        ageHours: e.ageHours,
        confidence: e.confidence,
        valueScore: e.valueScore,
        valueClass: e.valueClass,
        recommendation: e.recommendation,
        action: e.action,
        execution: e.execution,
        decisionSource: e.decisionSource,
        reasons: e.reasons || [],
        valueReasons: e.valueReasons || [],
        purpose: e.purpose || "",
        suggestedPath: org.suggestedPath || null,
        suggestedSourcePath: org.suggestedSourcePath || null,
        suggestedName: org.suggestedName || null,
      };
    }),
    entriesTruncated: (plan.entries || []).length > limit,
  };
}

function slimRun(run) {
  if (!run) return null;
  return {
    runId: run.runId,
    planId: run.planId,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    status: run.status,
    counts: run.counts,
    bytes: run.bytes,
    archiveRoot: run.archiveRoot,
  };
}

function slimStatus(st) {
  return {
    ok: true,
    root: st.root,
    stateRoot: st.stateRoot,
    archiveRoot: st.archiveRoot,
    counts: st.counts,
    lock: st.lock || null,
    latestPlan: st.latestPlan
      ? {
          planId: st.latestPlan.planId,
          status: st.latestPlan.status,
          createdAt: st.latestPlan.createdAt,
          expiresAt: st.latestPlan.expiresAt,
          candidateCount: st.latestPlan.candidateCount,
          selectedCount: st.latestPlan.selectedCount,
          actionCounts: st.latestPlan.actionCounts,
        }
      : null,
    latestRun: slimRun(st.latestRun),
    runs: (st.runs || []).slice(0, 20).map(slimRun),
  };
}

function num(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error("Expected a number, got " + JSON.stringify(value));
  return n;
}

function printHuman(cmd, out) {
  if (cmd === "scan") {
    console.log("Workspace: " + out.root);
    console.log(
      "Cleanliness: " +
        out.score.score +
        "/100 (" +
        scoreLabel(out.score.score) +
        ") — " +
        out.score.assessedFiles +
        " assessed files" +
        (out.truncated ? " [provisional: bounded scan]" : "")
    );
    const c = out.valueCounts || {};
    console.log(
      "Categories: disposable " +
        (c.disposable || 0) +
        ", intermediate " +
        (c.intermediate || 0) +
        ", uncertain " +
        (c.uncertain || 0) +
        ", valuable " +
        (c.valuable || 0) +
        ", protected " +
        (c.protected || 0)
    );
    console.log("Candidates: " + out.candidateCount + " (" + fmtBytes(out.totalCandidateBytes) + ")");
    for (const item of out.candidates) {
      console.log(
        "  [" +
          item.valueClass +
          "/" +
          item.action +
          "] " +
          item.relativePath +
          "  " +
          fmtBytes(item.size) +
          "  — " +
          (item.purpose || (item.reasons || []).join(", "))
      );
    }
    if (out.candidateCount > out.candidates.length) {
      console.log("  ... and " + (out.candidateCount - out.candidates.length) + " more");
    }
    for (const w of out.warnings || []) console.log("  ! " + w);
    return;
  }
  if (cmd === "plan") {
    if (!out.selectedCount) {
      console.log("No eligible candidates for a plan right now (0 selected, " + out.skippedCount + " skipped).");
    } else {
      console.log(
        "Plan " +
          out.planId +
          ": " +
          out.selectedCount +
          " file(s), " +
          fmtBytes(out.selectedBytes) +
          " — " +
          Object.entries(out.actionCounts || {})
            .filter(([, v]) => v > 0)
            .map(([k, v]) => k + " " + v)
            .join(", ")
      );
      for (const e of out.entries) console.log("  [" + e.action + "] " + e.relativePath + " → " + (e.suggestedPath || ""));
      console.log("Expires: " + out.expiresAt);
      console.log("Confirm with: apply --root <dir> --plan " + out.planId + " --token " + out.token);
    }
    for (const w of out.warnings || []) console.log("  ! " + w);
    return;
  }
  if (cmd === "apply") {
    console.log(
      "Run " +
        out.runId +
        ": " +
        out.status +
        " — quarantined " +
        ((out.counts && out.counts.quarantined) || 0) +
        ", failed " +
        ((out.counts && out.counts.failed) || 0) +
        ", conflicts " +
        ((out.counts && out.counts.conflicts) || 0)
    );
    console.log("Archive: " + out.archiveRoot);
    for (const e of out.errors || []) console.log("  ! " + (e.relativePath || "") + " " + (e.message || e.error || ""));
    return;
  }
  if (cmd === "restore") {
    console.log("Restore " + out.runId + ": " + out.status + " — restored " + out.restored + ", conflicts " + (out.conflicts || []).length);
    return;
  }
  if (cmd === "status") {
    console.log("Workspace: " + out.root);
    console.log("Archived files: " + out.counts.archivedFiles + " (" + fmtBytes(out.counts.archivedBytes) + "), runs: " + out.counts.runs);
    if (out.latestRun) console.log("Latest run: " + out.latestRun.runId + " [" + out.latestRun.status + "]");
    if (out.latestPlan) console.log("Latest plan: " + out.latestPlan.planId + " [" + out.latestPlan.status + "]");
    return;
  }
  console.log(JSON.stringify(out, null, 2));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0] || "scan";
  if (opts.help || cmd === "help") {
    console.log(
      "Usage:\n" +
        "  workspace-cleanup.mjs scan    [--root DIR] [--json] [--limit N]\n" +
        "  workspace-cleanup.mjs inventory [--root DIR] --json [--offset N] [--limit N]\n" +
        "  workspace-cleanup.mjs archives [--root DIR] --json [--offset N] [--limit N]\n" +
        "  workspace-cleanup.mjs similar [--root DIR] --json [--limit N]\n" +
        "  workspace-cleanup.mjs plan    [--root DIR] [--json] [--include-review] [--include-retain]\n" +
        "  workspace-cleanup.mjs apply   [--root DIR] --plan ID --token TOKEN [--json]\n" +
        "  workspace-cleanup.mjs restore [--root DIR] --run ID [--json]\n" +
        "  workspace-cleanup.mjs status  [--root DIR] [--json]\n" +
        "  workspace-cleanup.mjs explain [--root DIR] --path REL [--json]"
    );
    return 0;
  }
  if (!["scan", "inventory", "diff", "similar", "plan", "apply", "archives", "restore", "status", "explain"].includes(cmd)) {
    throw new Error("Unknown command: " + cmd);
  }
  const root = path.resolve(String(opts.root || process.cwd()));
  let stat;
  try {
    stat = fs.statSync(root);
  } catch (e) {
    throw new Error("Cannot read workspace " + root + ": " + (e && e.code ? e.code : String(e)));
  }
  if (!stat.isDirectory()) throw new Error("Not a directory: " + root);

  const { resolveConfig } = await import(engineUrl("config.js"));
  const config = resolveConfig(portConfig(root, opts), { workspaceRoot: root });
  const limit = Math.max(1, num(opts.limit, 200));
  let out;
  let human = cmd;

  if (cmd === "scan") {
    const { scanWorkspace } = await import(engineUrl("scan.js"));
    const { cleanliness } = await import(engineUrl("inventory.js"));
    const scan = await scanWorkspace(root, config);
    const score = cleanliness(scan);
    const candidates = (scan.candidates || []).map(slimCandidate).sort((a, b) => {
      const rank = c => ["delete", "archive"].includes(c.action) ? 0 : c.action === "review" ? 1 : 2;
      return rank(a) - rank(b) || (b.size || 0) - (a.size || 0) || a.relativePath.localeCompare(b.relativePath);
    });
    const largest = [...candidates].sort((a,b) => b.size - a.size).slice(0, 3);
    const { selectCandidates } = await import(engineUrl("scan.js"));
    const eligible = selectCandidates(scan, {
      maxFiles: config.maxArchiveFiles, maxBytes: config.maxArchiveBytes
    });
    const totalCandidateBytes = candidates.reduce((s, c) => s + (c.size || 0), 0);
    out = {
      ok: true,
      root: scan.root,
      scannedAt: scan.scannedAt,
      totalFiles: scan.totalFiles,
      totalBytes: scan.totalBytes,
      counts: scan.counts,
      valueCounts: scan.valueCounts,
      trackedCount: scan.trackedCount,
      truncated: scan.truncated === true,
      skippedSymlinks: scan.skippedSymlinks,
      score: {
        score: score.score,
        label: scoreLabel(score.score),
        assessedFiles: score.assessedFiles,
        counts: score.counts,
        penalties: score.penalties,
        complete: score.complete,
        excludedPrefixes: score.excludedPrefixes || [],
        formula: score.formula,
      },
      candidateCount: scan.candidateCount,
      totalCandidateBytes, largest, eligibleBytes: eligible.bytes,
      candidates: candidates.slice(0, limit),
      warnings: scan.warnings || [],
      ignorePatterns: scan.ignorePatterns || [],
      settings: {
        cleanlinessThreshold: config.cleanlinessThreshold,
        mode: config.mode,
        minAgeHours: config.minAgeHours,
        maxArchiveFiles: config.maxArchiveFiles,
        maxArchiveBytes: config.maxArchiveBytes,
        planTtlMs: config.planTtlMs,
        stateDir: config.stateDir,
        catalogEnabled: config.catalogEnabled !== false,
        ignoreFile: [".cleanupignore", ".hygieneignore"].some(name => fs.existsSync(path.join(root, name))),
        configFile: ["workspace-cleanup.config.json", "workspace-hygiene.config.json"].some(name => fs.existsSync(path.join(root, name))),
      },
      coverage: scan.catalogCoverage
        ? { complete: scan.catalogCoverage.complete, truncated: scan.catalogCoverage.truncated, excludedPrefixes: scan.catalogCoverage.excludedPrefixes || [] }
        : null,
    };
  } else if (cmd === "inventory") {
    const { inventory } = await import("./workspace-review.mjs");
    out = { ok: true, ...(await inventory(root, config, {
      ...request(opts), offset: Math.max(0, Math.floor(num(opts.offset, 0))), limit: Math.min(40, limit),
    })) };
  } else if (cmd === "diff") {
    const { compareFiles } = await import("./workspace-review.mjs");
    out = { ok: true, ...(await compareFiles(root, config, request(opts), Math.max(0, Math.floor(num(opts.offset, 0))))) };
  } else if (cmd === "similar") {
    const { findSimilar } = await import("./workspace-similarity.mjs");
    const { evidence } = await import("./workspace-review.mjs");
    const result = await findSimilar(root, config, limit);
    out = { ok: true, ...result,
      matches: result.matches.map(match => ({ ...match, evidence: evidence(match.left, match.right) })),
    };
  } else if (cmd === "plan") {
    const { planWorkspace } = await import(engineUrl("transaction.js"));
    let scan;
    let pair;
    const review = request(opts);
    if (review !== null) {
      if (!Array.isArray(review) || !review.length || review.some(item =>
        typeof item.path !== "string" || !["archive", "delete"].includes(item.action) ||
        !Number.isFinite(item.modified) || !Number.isFinite(item.size))) throw new Error("Invalid file decisions");
      const paths = new Set(review.map(item => item.path));
      if (paths.size !== review.length) throw new Error("Duplicate file decisions");
      const { scanWorkspace } = await import(engineUrl("scan.js"));
      const { workspaceContext } = await import(engineUrl("transaction.js"));
      const context = await workspaceContext(root, config);
      const relativeArchive = path.relative(context.root, context.archiveRoot);
      if (review.some(item => item.action === "archive") &&
          (!relativeArchive || relativeArchive === ".." || relativeArchive.startsWith(".." + path.sep) || path.isAbsolute(relativeArchive))) {
        throw new Error("Review archive must be inside the workspace. Check the archive configuration.");
      }
      scan = await scanWorkspace(root, config);
      if (scan.truncated) throw new Error("Inventory scan is incomplete. No files moved.");
      const returned = new Map(scan.catalogEntries.map(item => [item.relativePath, item]));
      for (const item of review) {
        const current = returned.get(item.path);
        if (!current || !current.comparisonAllowed || current.valueClass === "protected") {
          throw new Error("Protected or excluded file: " + item.path);
        }
        if (current.size !== item.size || current.mtimeMs !== item.modified) {
          throw new Error("File changed. Refresh the inventory: " + item.path);
        }
      }
      scan.candidates = scan.candidates.filter(candidate => paths.has(candidate.relativePath));
    } else if (opts.pair) {
      pair = JSON.parse(decodeURIComponent(opts.pair));
      const { scanWorkspace } = await import(engineUrl("scan.js"));
      const { validatePair } = await import("./workspace-similarity.mjs");
      scan = await scanWorkspace(root, config);
      await validatePair(scan, config, pair);
      scan.candidates = scan.candidates.filter(c => c.relativePath === pair.move.path);
    } else if (opts.exclude) {
      const paths = JSON.parse(decodeURIComponent(opts.exclude));
      if (!Array.isArray(paths) || paths.some(p => typeof p !== "string")) throw new Error("Invalid exclusions");
      const excluded = new Set(paths);
      const kept = opts.kept ? JSON.parse(decodeURIComponent(opts.kept)) : [];
      if (!Array.isArray(kept) || kept.some(item => typeof item.path !== "string" || !Number.isFinite(item.size) || !Number.isFinite(item.modified))) throw new Error("Invalid kept-file records");
      const { scanWorkspace } = await import(engineUrl("scan.js"));
      scan = await scanWorkspace(root, config);
      const current = new Map(scan.catalogEntries.map(item => [item.relativePath, item]));
      for (const item of kept) {
        const file = current.get(item.path);
        if (file && file.size === item.size && file.mtimeMs === item.modified) excluded.add(item.path);
      }
      scan.candidates = scan.candidates.filter(c => !excluded.has(c.relativePath));
    }
    const plan = await planWorkspace(root, config, {
      scan,
      decisions: review ? review.map(item => ({ relativePath: item.path, action: item.action }))
        : pair ? [{ relativePath: pair.move.path, action: "archive" }] : undefined,
      recycleDeletes: review !== null,
      includeMedium: opts.includeMedium === true,
      includeRetain: opts.includeRetain === true,
      includeReview: opts.includeReview === true,
      maxFiles: num(opts["max-files"], undefined),
      maxBytes: num(opts["max-bytes"], undefined),
      ttlMs: num(opts.ttl, undefined),
    });
    if (plan.entries.some(e => e.execution === "delete")) throw new Error("Permanent deletion blocked");
    if (pair && (plan.entries.length !== 1 || plan.entries[0].relativePath !== pair.move.path ||
        plan.entries[0].sha256 !== pair.move.hash || plan.entries[0].execution !== "quarantine")) {
      throw new Error("File is ineligible or changed. Check age and archive limits.");
    }
    if (review) {
      const entries = new Map(plan.entries.map(entry => [entry.relativePath, entry]));
      for (const item of review) {
        const entry = entries.get(item.path);
        if (!entry || entry.action !== item.action || entry.size !== item.size || entry.mtimeMs !== item.modified) {
          throw new Error("File changed or is ineligible: " + item.path + ". " + plan.warnings.join(" "));
        }
      }
    }
    out = slimPlan(plan, review ? review.length : limit);
    if (review) {
      const { workspaceContext } = await import(engineUrl("transaction.js"));
      out.archiveRoot = (await workspaceContext(root, config)).archiveRoot;
    }
    if (pair) out.pair = pair;
    const { verificationCommands } = await import(engineUrl("verification.js"));
    out.checks = (await verificationCommands(root, config)).map(c => [c.command, ...c.args]);
  } else if (cmd === "apply") {
    if (!opts.plan) throw new Error("--plan is required");
    if (!opts.token) throw new Error("--token is required");
    const { applyPlan } = await import(engineUrl("transaction.js"));
    const ref = { planId: String(opts.plan), token: String(opts.token) };
    const options = {
      confirm: opts.confirm !== false, dryRun: opts.dryRun === true,
      organize: opts.organize === true, permanentDelete: false, catalogConfirm: false, recycleFile,
    };
    let verify;
    if (opts.verify && !opts.dryRun) {
      const { verificationCommands, runChecks } = await import(engineUrl("verification.js"));
      const commands = await verificationCommands(root, config);
      if (!commands.length || JSON.stringify(commands.map(c => [c.command, ...c.args])) !== decodeURIComponent(opts.checks || "")) {
        throw new Error("Project checks changed. Review a new plan.");
      }
      // Validate the plan and token before running project code.
      const preview = await applyPlan(root, config, ref, { ...options, dryRun: true });
      if (preview.status !== "dry-run") throw new Error("Cannot verify this plan");
      verify = () => runChecks(root, config, commands);
      if (!(await verify()).ok) throw new Error("Baseline checks failed. No files moved.");
    }
    if (opts.pair) {
      const { scanWorkspace } = await import(engineUrl("scan.js"));
      const { validatePair } = await import("./workspace-similarity.mjs");
      await validatePair(await scanWorkspace(root, config), config, JSON.parse(decodeURIComponent(opts.pair)));
    }
    const res = await applyPlan(root, config, ref, options);
    out = { ok: true, ...res };
    if (verify) {
      try {
        out.verification = (await verify()).ok ? "passed" : "failed";
      } catch (error) {
        out.verification = "failed";
        out.verificationError = error.message;
      }
    }
  } else if (cmd === "archives") {
    const { status } = await import(engineUrl("transaction.js"));
    const { archivedEntries } = await status(root, config, { includeArchived: true });
    const offset = Math.max(0, Math.floor(num(opts.offset, 0)));
    out = { ok: true, total: archivedEntries.length, files: archivedEntries.slice(offset, offset + Math.min(limit, 40)) };
  } else if (cmd === "restore") {
    if (!opts.run) throw new Error("--run is required");
    const { restoreRun } = await import(engineUrl("transaction.js"));
    const paths = request(opts);
    if (paths !== null && (!Array.isArray(paths) || !paths.length || paths.some(item => typeof item !== "string"))) {
      throw new Error("Invalid restore selection");
    }
    const res = await restoreRun(root, config, { runId: String(opts.run) }, {
      confirm: true, dryRun: opts.dryRun === true, paths: paths ?? undefined,
    });
    out = { ...res, ok: paths !== null && Array.isArray(res.conflicts) ? true : res.ok !== false };
  } else if (cmd === "status") {
    const { status } = await import(engineUrl("transaction.js"));
    out = slimStatus(await status(root, config, { limit: 20 }));
  } else if (cmd === "explain") {
    if (!opts.path) throw new Error("--path is required");
    const { explainPath } = await import(engineUrl("scan.js"));
    out = { ok: true, ...(await explainPath(root, String(opts.path), config)) };
  }

  if (opts.json) console.log(JSON.stringify(out));
  else printHuman(human, out);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code || 0;
  },
  (e) => {
    const msg = String((e && e.message) || e);
    const code = (e && e.code) || "HYGIENE_ERROR";
    if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: msg, code }));
    else console.error(msg);
    process.exitCode = 2;
  }
);
