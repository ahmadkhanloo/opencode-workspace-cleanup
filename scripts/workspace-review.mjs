import { scanWorkspace } from "../engine/src/scan.js";
import { findSimilar, inspect } from "./workspace-similarity.mjs";
import path from "node:path";

function versionInfo(file) {
  const name = path.basename(file.path, path.extname(file.path));
  const result = /^(.*?)[-_. ]v(?:ersion)?[-_. ]?(\d+(?:\.\d+)*)$/i.exec(name);
  return result && { stem: result[1].toLowerCase(), parts: result[2].split(".").map(Number) };
}

function versionOrder(left, right) {
  const a = versionInfo(left);
  const b = versionInfo(right);
  if (!a || !b || a.stem !== b.stem) return 0;
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const difference = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function evidence(left, right) {
  const date = Math.sign(left.modified - right.modified);
  const version = versionOrder(left, right);
  if (date && version && date !== version) return { conflict: true };
  const order = version || date;
  return { older: order < 0 ? left.path : order > 0 ? right.path : null, probable: !(date && version) };
}

export async function inventory(root, config, { offset, limit, filter, decisionPaths, compare, section }) {
  const scan = await scanWorkspace(root, config);
  const matches = compare ? await findSimilar(root, config, 100000, scan) : null;
  const labels = new Map();
  function label(file, value) {
    if (!labels.has(file)) labels.set(file, new Set());
    labels.get(file).add(value);
  }
  const peers = new Map();
  for (const match of matches?.matches ?? []) {
    const details = evidence(match.left, match.right);
    for (const [file, other] of [[match.left, match.right], [match.right, match.left]]) {
      label(file.path, match.kind === "identical" ? "Identical" : "Similar");
      if (details.conflict) label(file.path, "Needs review");
      if (details.older === file.path) label(file.path, details.probable ? "Possibly older" : "Older version");
      const rank = versionOrder(file, other) ? 2 : match.kind === "text" ? 1 : 0;
      if (!peers.has(file.path) || rank > peers.get(file.path).rank) {
        peers.set(file.path, { rank, match: { ...match, evidence: details, peer: other.path } });
      }
    }
  }
  const selected = decisionPaths ? new Set(decisionPaths.paths) : null;
  const candidates = new Map((scan.candidates || []).map(candidate => [candidate.relativePath, candidate]));
  const rows = [];
  for (const entry of scan.catalogEntries) {
    const { relativePath: file, size, mtimeMs, valueClass } = entry;
    const candidate = candidates.get(file);
    if (section === "attention" && !candidate && valueClass !== "uncertain") continue;
    const status = [...(labels.get(file) ?? [])];
    if (status.includes("Needs review")) {
      for (const labelName of ["Possibly older", "Older version"]) {
        const index = status.indexOf(labelName);
        if (index >= 0) status.splice(index, 1);
      }
    } else if (status.includes("Older version") && status.includes("Possibly older")) {
      status.splice(status.indexOf("Possibly older"), 1);
    }
    if (valueClass === "protected" || !entry.comparisonAllowed) status.push("Protected");
    if (section && valueClass === "uncertain" && !status.includes("Needs review")) status.push("Needs review");
    if (!status.length) status.push(matches?.assessed.has(file) && !matches.bounded ? "No match found" : "Not compared");
    if (section === "older" && !status.includes("Older version") && !status.includes("Possibly older")) continue;
    if (section === "review" && !status.includes("Needs review")) continue;
    if (filter && !status.includes(filter)) continue;
    if (selected && (selected.has(file) === decisionPaths.invert)) continue;
    const actionRank = status.includes("Protected") ? 5
      : status.includes("Needs review") ? 0
      : status.includes("Older version") || status.includes("Possibly older") ? 1
      : valueClass === "disposable" || valueClass === "intermediate" ? 2
      : status.includes("Identical") || status.includes("Similar") ? 3 : 4;
    rows.push({ path: file, size, modified: mtimeMs, status, match: peers.get(file)?.match, actionRank,
      reason: candidate?.purpose || entry.purpose || (valueClass === "uncertain" ? "Needs review" : "Cleanup suggestion"),
      reasons: candidate?.valueReasons || candidate?.reasons || entry.reasons || [],
      suggestedAction: candidate?.action || entry.action, valueClass,
      readOnly: valueClass === "protected" || !entry.comparisonAllowed });
  }
  rows.sort((a, b) => a.actionRank - b.actionRank || a.path.localeCompare(b.path));
  return {
    total: rows.length, files: rows.slice(offset, offset + limit), scanned: scan.catalogEntries.length,
    limited: scan.truncated || !!matches?.bounded, excluded: scan.catalogCoverage.excludedPrefixes.length,
  };
}

function textLines(bytes) {
  if (!bytes) throw new Error("Comparison supports UTF-8 code and text files up to 256 KiB.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error("Binary content cannot be compared as text.");
  const lines = text === "" ? [] : text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1200) throw new Error("Comparison is limited to 1,200 lines per file.");
  return lines;
}

export async function compareFiles(root, config, pair, offset = 0) {
  if (!pair?.left || !pair?.right || pair.left.path === pair.right.path) throw new Error("Two different files are required.");
  const scan = await scanWorkspace(root, config);
  const sides = await Promise.all([pair.left, pair.right].map(async member => {
    const item = scan.catalogEntries.find(entry => entry.relativePath === member.path);
    if (!item?.comparisonAllowed) throw new Error("File is outside the comparison scope.");
    const result = await inspect(scan.root, item, true);
    if (member.hash && result.file.hash !== member.hash || member.modified !== undefined && member.modified !== result.file.modified) {
      throw new Error("File changed. Find matches again.");
    }
    return result;
  }));
  const [left, right] = sides.map(side => textLines(side.textBytes));
  const width = right.length + 1;
  const table = new Uint16Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const index = i * width + j;
      table[index] = left[i] === right[j] ? 1 + table[index + width + 1] : Math.max(table[index + width], table[index + 1]);
    }
  }
  const changes = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      i++;
      j++;
    } else if (i < left.length && (j === right.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      changes.push({ line: i + 1, side: "left", text: left[i++] });
    } else {
      changes.push({ line: j + 1, side: "right", text: right[j++] });
    }
  }
  const page = changes.slice(offset, offset + 24).map(change => ({
    ...change, text: change.text.length > 800 ? change.text.slice(0, 800) + " … [line preview]" : change.text,
  }));
  return { total: changes.length, offset, changes: page };
}
