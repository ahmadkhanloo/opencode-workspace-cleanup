import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { explainPath, scanWorkspace } from "../engine/src/scan.js";

const maxBytes = 32 * 1024 * 1024;
const textLimit = 256 * 1024;
export const textTypes = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".r", ".rs", ".go", ".java", ".c", ".cpp", ".h", ".cs", ".css", ".sql", ".toml", ".ps1", ".sh", ".txt", ".md", ".csv", ".json", ".log", ".html", ".xml", ".yaml", ".yml", ".tsv"]);

// Compare overlapping three-word sequences, keeping punctuation and case.
function shingles(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (text.includes("\0")) return null;
  const words = text.normalize("NFC").match(/[\p{L}\p{M}\p{N}_]+|[^\s]/gu) || [];
  if (words.length < 20 || words.length > 20000) return null;
  const set = new Set();
  for (let i = 2; i < words.length; i++) {
    set.add(words.slice(i - 2, i + 1).join(" "));
  }
  return set.size >= 12 ? set : null;
}

export async function inspect(root, item, includeText = false) {
  const file = path.resolve(root, item.relativePath);
  if (await realpath(file) !== file) throw new Error("Indirect path");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== item.size || stat.mtimeMs !== item.mtimeMs) {
      throw new Error("Changed since scan");
    }
    const hash = createHash("sha256");
    const text = stat.size <= textLimit && textTypes.has(path.extname(file).toLowerCase());
    const chunks = [];
    let size = 0;
    if (stat.size > 0) for await (const chunk of handle.createReadStream({ autoClose: false, end: stat.size - 1 })) {
      hash.update(chunk);
      size += chunk.length;
      if (text) chunks.push(chunk);
    }
    const after = await handle.stat();
    if (size !== stat.size || after.size !== size || after.mtimeMs !== stat.mtimeMs) {
      throw new Error("Changed while reading");
    }
    return {
      file: { path: item.relativePath, size, hash: hash.digest("hex"), modified: stat.mtimeMs },
      words: text ? shingles(Buffer.concat(chunks)) : null,
      ...(includeText && text ? { textBytes: Buffer.concat(chunks) } : {}),
    };
  } finally {
    await handle.close();
  }
}

export async function findSimilar(root, config, limit, inventory) {
  // Document extensions are searchable even when the normal policy protects them.
  const scan = inventory ?? await scanWorkspace(root, {
    ...config, candidateExtensions: [...new Set([...config.candidateExtensions, "txt", "md"])],
  });
  const groups = new Map();
  const texts = new Map();
  const matches = [];
  const assessed = new Set();
  let checked = 0, bytes = 0, skipped = 0, comparisons = 0;
  let bounded = scan.truncated;
  const files = scan.catalogEntries.filter(f =>
    f.comparisonAllowed && f.name !== "workspace-cleanup.config.json");
  for (const item of files) {
    if (item.size > maxBytes || checked >= 2000 || bytes + item.size > 256 * 1024 * 1024) {
      skipped++;
      continue;
    }
    bytes += item.size;
    let current;
    try {
      current = await inspect(scan.root, item);
    } catch {
      skipped++;
      continue;
    }
    checked++;
    const { file, words } = current;
    const ext = path.extname(file.path).slice(1).toLowerCase();
    file.readOnly = item.valueClass === "protected" || ((ext === "txt" || ext === "md") && !config.candidateExtensions.includes(ext));
    if (words) assessed.add(file.path);
    if (groups.has(file.hash)) {
      matches.push({ kind: "identical", left: groups.get(file.hash), right: file });
    } else {
      groups.set(file.hash, file);
    }
    if (!words) continue;

    const previous = texts.get(ext) || [];
    for (const other of previous) {
      if (other.file.hash === file.hash) continue;
      if (comparisons >= 10000) {
        bounded = true;
        break;
      }
      const smaller = Math.min(words.size, other.words.size);
      const larger = Math.max(words.size, other.words.size);
      if (smaller < 0.9 * larger) continue;
      comparisons++;
      let shared = 0;
      for (const word of words) if (other.words.has(word)) shared++;
      const similarity = shared / (words.size + other.words.size - shared);
      if (similarity >= 0.9) {
        matches.push({ kind: "text", similarity, left: other.file, right: file });
      }
    }
    if (previous.length < 300) previous.push(current);
    else bounded = true;
    texts.set(ext, previous);
  }
  matches.sort((a, b) => (b.similarity ?? 1) - (a.similarity ?? 1) || b.right.size - a.right.size);
  return { checked, skipped, bounded: bounded || skipped > 0 || matches.length > limit,
    count: matches.length, matches: matches.slice(0, limit), ...(inventory ? { assessed } : {}) };
}

export async function validatePair(scan, config, pair) {
  if (scan.truncated || !pair || !pair.keep || !pair.move || pair.keep.path === pair.move.path) {
    throw new Error("Review a complete scan and choose two different files");
  }
  const files = [];
  for (const member of [pair.keep, pair.move]) {
    const item = scan.catalogEntries.find(f => f.relativePath === member.path);
    if (!item || item.size <= 0 || item.size > maxBytes || item.name === "workspace-cleanup.config.json") {
      throw new Error("File is outside the review scope");
    }
    const info = await explainPath(scan.root, item.relativePath, config);
    const protectedKeeper = member === pair.keep && info.reasons.includes("source-or-config-extension")
      && /\.(?:txt|md)$/i.test(item.relativePath);
    if (info.ignored || info.tracked || !info.managed || !info.exists ||
        (!protectedKeeper && (info.protected || item.valueClass === "protected"))) {
      throw new Error("Protected, ignored or tracked file");
    }
    const current = await inspect(scan.root, item);
    if (current.file.hash !== member.hash) throw new Error("File changed. Scan again.");
    files.push(current);
  }
  const [a, b] = files;
  if (a.file.hash !== b.file.hash) {
    if (!a.words || !b.words || path.extname(a.file.path).toLowerCase() !== path.extname(b.file.path).toLowerCase()) {
      throw new Error("Files no longer match");
    }
    let shared = 0;
    for (const word of a.words) if (b.words.has(word)) shared++;
    if (shared / (a.words.size + b.words.size - shared) < 0.9) throw new Error("Files no longer match");
  }
}
