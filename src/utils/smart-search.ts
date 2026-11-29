import { promises as fs } from "node:fs";
import path from "node:path";
import type { SymbolEntry } from "../tools/read-slices.js";
import { execBinaryAsync, withNonInteractiveGitEnv } from "./exec-utils.js";
import { isLikelyBinary, resolvePath, toPosixPath } from "./fs-utils.js";
import { sliceSafeChars } from "./output-filter.js";

export interface SmartSearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
}
export interface SmartFileMatches {
  file: string;
  lines: SmartSearchLine[];
}
export type SymbolBucket = "definitions" | "exports/imports" | "usages" | "tests/comments";
export type SymbolExtractor = (filePath: string, content: string) => SymbolEntry[];
export interface RenderedSmartSection {
  text: string;
  customFit?: (charBudget: number, byteBudget: number) => string | null;
}

export const SYMBOL_BUCKETS: readonly SymbolBucket[] = ["definitions", "exports/imports", "usages", "tests/comments"];

const MAX_ENC_LINES = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;
const C_EXTS = new Set([".java", ".kt", ".kts", ".cs", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".m", ".mm", ".swift"]);
const STMT_KW_RE = /^(?:return|throw|await|yield|new|delete|typeof|case|else|raise|assert|del|go|defer|package|import|from|export|if|for|while|switch|catch|with)\b/;
const CTRL_KW_RE = /^(?:if|for|while|switch|catch|with)$/;

const bLen = (s: string): number => Buffer.byteLength(s, "utf8");
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const buildSymbolRegexPattern = (sym: string): string =>
  /^[A-Za-z0-9_]+$/.test(sym) ? `\\b${escapeRegExp(sym)}\\b` : escapeRegExp(sym);
export const isTestFilePath = (rel: string): boolean => TEST_PATH_RE.test(rel);
export const isCommentLine = (t: string): boolean =>
  t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#");

export function createSymbolClassifier(symbol: string, caseSensitive = true): (relPath: string, lineText: string) => SymbolBucket {
  const fl = caseSensitive ? "" : "i";
  const s = `${/^[A-Za-z0-9_]/.test(symbol) ? "\\b" : ""}${escapeRegExp(symbol)}${/[A-Za-z0-9_]$/.test(symbol) ? "\\b" : ""}`;
  const mod = "(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|virtual|override|async|synchronized|inline|constexpr|explicit|extern|friend|get|set)";
  const impExpRe = new RegExp(`^(?:import\\b|export\\s+(?:type\\s+)?\\{|export\\s+\\*|export\\s+default\\s+${s}(?![A-Za-z0-9_$])|from\\s+\\S+\\s+import\\b|(?:pub(?:\\([^)]*\\))?\\s+)?use\\s+|(?:module\\.)?exports(?:\\.[A-Za-z0-9_$]+)?\\s*=)|\\brequire\\s*\\(`, fl);
  const defRes = [
    `^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|interface|type|(?:const\\s+)?enum|namespace)\\s+${s}(?=\\s|[<(={:;]|$)`,
    `^(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+${s}\\s*(?::[^=]+)?=(?!=)`,
    `^(?:${mod}\\s+)+\\*?${s}\\s*(?:<[^>]*>)?\\s*\\(`,
    `^(?:(?:async\\s+)?def\\s+${s}\\s*\\(|class\\s+${s}\\s*(?:\\(|:))`,
    `^(?:func\\s+(?:\\([^)]*\\)\\s*)?${s}\\s*(?:\\[[^\\]]*\\])?\\s*\\(|type\\s+${s}(?=\\s|\\[|$))`,
    `^(?:pub(?:\\([^)]*\\))?\\s+)?(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern(?:\\s+"[^"]*")?\\s+)?(?:fn|struct|enum|trait|type|mod|macro_rules!)\\s+${s}(?=\\s|[<({:;!]|$)`,
    `^(?:(?:${mod}|template\\s*<[^>]*>)\\s+)*(?:class|interface|struct|enum|record)\\s+${s}(?=\\s|[<:{;]|$)`,
    `^${mod}\\s+[A-Za-z0-9_:<>,\\s*&[\\]?~]+\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`,
  ].map((p) => new RegExp(p, fl));
  const bareMethodRe = new RegExp(`^\\*?${s}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::[^{;]+)?\\s*\\{`, fl);
  const cMethodRe = new RegExp(`^[A-Za-z_~][A-Za-z0-9_:<>,\\s*&[\\]?]*\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`, fl);
  const isCtrl = CTRL_KW_RE.test(symbol);

  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t) || isTestFilePath(rel)) return "tests/comments";
    if (impExpRe.test(t)) return "exports/imports";
    if (defRes.some((re) => re.test(t)) || (!isCtrl && bareMethodRe.test(t))) return "definitions";
    if (C_EXTS.has(path.posix.extname(rel).toLowerCase()) && !STMT_KW_RE.test(t) && cMethodRe.test(t)) return "definitions";
    return "usages";
  };
}

function shrinkLine(prefix: string, text: string, maxC: number, maxB: number): string | null {
  const ac = maxC - prefix.length;
  const ab = maxB - bLen(prefix);
  if (ac < 12 || ab < 12) return null;
  let w = Math.min(text.length, Math.max(8, Math.min(ac, ab) - 3));
  for (let i = 0; i < 6; i++) {
    const c = `${prefix}${sliceSafeChars(text, w)}${w < text.length ? "..." : ""}`;
    const cb = bLen(c);
    if (c.length <= maxC && cb <= maxB) return c;
    w = Math.floor(w * Math.min(ac / c.length, ab / cb)) - 2;
    if (w < 8) break;
  }
  return null;
}

interface RenderItem {
  bucket?: SymbolBucket;
  file: string;
  body: string;
  compactBody?: string;
  shrinkPrefix?: string;
  shrinkText?: string;
  hitCount: number;
}

function capBucketedItems(items: RenderItem[], maxHits: number, unit: "hits" | "blocks") {
  const kept: RenderItem[] = [];
  let keptHits = 0;
  let omNonTest = 0;
  let omTest = 0;
  for (const it of items) {
    if (keptHits < maxHits) {
      kept.push(it);
      keptHits += it.hitCount;
    } else if (it.bucket === "tests/comments") omTest += it.hitCount;
    else omNonTest += unit === "hits" ? it.hitCount : 1;
  }
  return { kept, omNonTest, omTest };
}

function createBudgetedRenderer(
  header: string,
  items: RenderItem[],
  bucketed: boolean,
  unit: "hits" | "blocks",
  baseOmNonTest: number,
  baseOmTest: number,
  scanTruncated: boolean,
  budgetExceeded: boolean,
): RenderedSmartSection {
  if (items.length === 0) {
    return { text: `${header}\n${budgetExceeded ? "(no matches before scan budget reached — narrow 'path' or 'glob')" : "(no matches)"}` };
  }
  const makeFooter = (omNonTest: number, omTest: number, shown: number): string => {
    if (!bucketed) {
      return omNonTest > 0 || scanTruncated || budgetExceeded
        ? `\n... [truncated: showed ${shown} of ${items.length}${scanTruncated ? "+" : ""} enclosing blocks${budgetExceeded ? "; scan budget reached" : ""}]`
        : "";
    }
    const p: string[] = [];
    if (omNonTest > 0) p.push(`+${omNonTest}${scanTruncated ? "+" : ""} more ${unit}`);
    if (omTest > 0) p.push(`+${omTest}${scanTruncated && omNonTest === 0 ? "+" : ""} hits in tests/comments`);
    if (!omNonTest && !omTest && scanTruncated) p.push(`truncated at ${shown} matches`);
    if (budgetExceeded) p.push("scan budget reached — narrow 'path' or 'glob'");
    return p.length ? `\n... (${p.join("; ")})` : "";
  };

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const hdrB = bLen(header);
    if (bounded && (cb <= header.length + 24 || bb <= hdrB + 24)) return null;
    const maxFtr = makeFooter(baseOmNonTest + items.length, baseOmTest + items.reduce((a, b) => a + b.hitCount, 0), items.length);
    const resC = bounded ? maxFtr.length : 0;
    const resB = bounded ? bLen(maxFtr) : 0;

    const parts = [header];
    let usedC = header.length, usedB = hdrB, shown = 0, omNonTest = baseOmNonTest, omTest = baseOmTest, stopped = false;
    let lastBucket: SymbolBucket | undefined, lastFile: string | undefined;

    for (const it of items) {
      if (stopped) {
        if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
        else omNonTest += unit === "hits" ? it.hitCount : 1;
        continue;
      }
      const needB = Boolean(bucketed && it.bucket && it.bucket !== lastBucket);
      const pfx = `${needB ? `\n[${it.bucket}]` : ""}${needB || it.file !== lastFile ? `\n${it.file}` : ""}`;
      const pfxB = bLen(pfx);
      let chunk = `\n${it.body}`;
      let chunkB = bLen(chunk);
      const fits = (c: number, b: number) => !bounded || (usedC + pfx.length + c + resC <= cb && usedB + pfxB + b + resB <= bb);

      if (!fits(chunk.length, chunkB)) {
        if (shown > 0) {
          stopped = true;
          if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
          else omNonTest += unit === "hits" ? it.hitCount : 1;
          continue;
        }
        const comp = it.compactBody ? `\n${it.compactBody}` : null;
        if (comp && fits(comp.length, bLen(comp))) {
          chunk = comp;
          chunkB = bLen(comp);
        } else {
          const s = shrinkLine(it.shrinkPrefix ?? "", it.shrinkText ?? it.body, cb - usedC - pfx.length - resC - 1, bb - usedB - pfxB - resB - 1);
          if (!s) return null;
          chunk = `\n${s}`;
          chunkB = bLen(chunk);
        }
        stopped = true;
      }
      parts.push(pfx, chunk);
      usedC += pfx.length + chunk.length;
      usedB += pfxB + chunkB;
      shown += 1;
      lastBucket = it.bucket;
      lastFile = it.file;
    }
    if (!shown) return null;
    const out = parts.join("");
    const ftr = makeFooter(omNonTest, omTest, shown);
    if (!ftr) return out;
    const full = `${out}${ftr}`;
    if (full.length <= cb && bLen(full) <= bb) return full;
    if (omTest > 0) {
      const sh = `${out}\n... (+${omTest} hits in tests/comments)`;
      if (sh.length <= cb && bLen(sh) <= bb) return sh;
    }
    return out;
  };
  return { text: render(Infinity, Infinity) ?? `${header}\n(no matches)`, customFit: render };
}

export function buildSymbolSection(params: {
  header: string;
  files: SmartFileMatches[];
  symbol: string;
  caseSensitive: boolean;
  maxResults: number;
  scanTruncated: boolean;
  budgetExceeded?: boolean;
  formatSnippet: (line: SmartSearchLine) => string;
}): RenderedSmartSection {
  const { header, files, symbol, caseSensitive, maxResults, scanTruncated, budgetExceeded = false, formatSnippet } = params;
  const classify = createSymbolClassifier(symbol, caseSensitive);
  const buckets: Record<SymbolBucket, RenderItem[]> = { definitions: [], "exports/imports": [], usages: [], "tests/comments": [] };
  for (const fm of files) {
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      const bucket = classify(fm.file, line.text);
      const prefix = `  ${line.lineNumber}: `;
      buckets[bucket].push({ bucket, file: fm.file, body: `${prefix}${formatSnippet(line)}`, shrinkPrefix: prefix, shrinkText: line.text, hitCount: 1 });
    }
  }
  const ordered = SYMBOL_BUCKETS.flatMap((b) => buckets[b]);
  const { kept, omNonTest, omTest } = capBucketedItems(ordered, maxResults, "hits");
  return createBudgetedRenderer(header, kept, true, "hits", omNonTest, omTest, scanTruncated, budgetExceeded);
}

function findInnermostSymbol(symbols: SymbolEntry[], ln: number): SymbolEntry | null {
  let best: SymbolEntry | null = null;
  let bestSpan = Infinity;
  for (const s of symbols) {
    if (s.startLine > ln || ln > s.endLine) continue;
    const span = s.endLine - s.startLine;
    if (!best || span < bestSpan || (span === bestSpan && (s.depth > best.depth || (s.depth === best.depth && s.startLine > best.startLine)))) {
      best = s;
      bestSpan = span;
    }
  }
  return best;
}

const fmtCodeLine = (lines: string[], ln: number, hit: boolean): string => {
  const raw = lines[ln - 1] ?? "";
  return `${hit ? ">" : " "} ${ln}: ${raw.length > 240 ? `${sliceSafeChars(raw, 240)}...` : raw}`;
};

function renderEnclosingBlock(sym: SymbolEntry | null, hits: number[], lines: string[], fallback?: string) {
  const sorted = [...new Set(hits)].sort((a, b) => a - b);
  const hitSet = new Set(sorted);
  if (!sym) {
    const out = sorted.map((ln) => (lines.length ? fmtCodeLine(lines, ln, true) : `> ${ln}: ${fallback ?? ""}`));
    return { body: out.join("\n"), compactBody: out[0] ?? "", lastHitLine: out[0] ?? "" };
  }
  const start = Math.max(1, sym.startLine);
  const end = Math.min(Math.max(start, sym.endLine), lines.length || sym.endLine);
  const hdr = `  [${sym.kind} ${sym.name} ${end > start ? `L${start}-L${end}` : `L${start}`}]`;
  const h0 = sorted[0]!;
  const h0Line = fmtCodeLine(lines, h0, true);
  const compact = [hdr, fmtCodeLine(lines, start, hitSet.has(start)), ...(h0 !== start ? [...(h0 > start + 1 ? ["  ..."] : []), h0Line] : [])].join("\n");

  if (end - start + 1 <= MAX_ENC_LINES) {
    const out = [hdr];
    for (let ln = start; ln <= end; ln++) out.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    return { body: out.join("\n"), compactBody: compact, lastHitLine: h0Line };
  }

  let ivs: Array<[number, number]> = [[start, Math.min(end, start + 2)]];
  const omitted: number[] = [];
  for (const hit of sorted) {
    const merged: Array<[number, number]> = [];
    for (const [lo, hi] of [...ivs, [Math.max(start, hit - 3), Math.min(end, hit + 3)] as [number, number]].sort((a, b) => a[0] - b[0])) {
      const prev = merged.at(-1);
      if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
      else merged.push([lo, hi]);
    }
    if (merged.reduce((a, [lo, hi]) => a + hi - lo + 1, 0) <= MAX_ENC_LINES) ivs = merged;
    else omitted.push(hit);
  }
  const out = [hdr];
  let prevEnd = 0;
  for (const [lo, hi] of ivs) {
    if (prevEnd > 0 && lo > prevEnd + 1) out.push("  ...");
    for (let ln = lo; ln <= hi; ln++) out.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    prevEnd = hi;
  }
  if (omitted.length) out.push(`  ... (+${omitted.length} more hits in symbol at ${omitted.slice(0, 4).map((l) => `L${l}`).join(",")}${omitted.length > 4 ? ",..." : ""})`);
  else if (prevEnd < end) out.push("  ...");
  return { body: out.join("\n"), compactBody: compact, lastHitLine: h0Line };
}

export async function buildEnclosingSection(params: {
  header: string;
  baseCwd: string;
  files: SmartFileMatches[];
  extractSymbols: SymbolExtractor;
  symbolMode?: { symbol: string; caseSensitive: boolean; maxResults: number };
  scanTruncated: boolean;
  budgetExceeded?: boolean;
}): Promise<RenderedSmartSection> {
  const { header, baseCwd, files, extractSymbols, symbolMode, scanTruncated, budgetExceeded = false } = params;
  const fileData = new Map<string, { lines: string[]; symbols: SymbolEntry[] }>();
  await Promise.all(files.map(async (fm) => {
    try {
      const abs = path.resolve(baseCwd, fm.file);
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
      const buf = await fs.readFile(abs);
      if (isLikelyBinary(buf)) return;
      const raw = buf.toString("utf8");
      const content = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
      fileData.set(fm.file, { lines: content.replace(/\r\n/g, "\n").split("\n"), symbols: extractSymbols(abs, content) });
    } catch { /* fallback */ }
  }));

  const classify = symbolMode ? createSymbolClassifier(symbolMode.symbol, symbolMode.caseSensitive) : null;
  const rank = (b?: SymbolBucket) => SYMBOL_BUCKETS.indexOf(b ?? "usages");
  const dedup = new Map<string, { file: string; sym: SymbolEntry | null; hits: number[]; fallback?: string; bucket?: SymbolBucket }>();
  for (const fm of files) {
    const data = fileData.get(fm.file);
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      const sym = data ? findInnermostSymbol(data.symbols, line.lineNumber) : null;
      const key = sym ? `${fm.file}\0${sym.startLine}\0${sym.endLine}` : `${fm.file}\0raw\0${line.lineNumber}`;
      const b = classify ? classify(fm.file, line.text) : undefined;
      const ex = dedup.get(key);
      if (ex) {
        ex.hits.push(line.lineNumber);
        if (b && ex.bucket && rank(b) < rank(ex.bucket)) ex.bucket = b;
      } else dedup.set(key, { file: fm.file, sym, hits: [line.lineNumber], fallback: line.text, bucket: b });
    }
  }

  let items: RenderItem[] = [...dedup.values()].map((e) => {
    const r = renderEnclosingBlock(e.sym, e.hits, fileData.get(e.file)?.lines ?? [], e.fallback);
    return { bucket: e.bucket, file: e.file, body: r.body, compactBody: r.compactBody, shrinkText: r.lastHitLine, hitCount: new Set(e.hits).size };
  });
  let omNonTest = 0, omTest = 0;
  if (symbolMode) {
    items.sort((a, b) => rank(a.bucket) - rank(b.bucket));
    ({ kept: items, omNonTest, omTest } = capBucketedItems(items, symbolMode.maxResults, "blocks"));
  }
  return createBudgetedRenderer(header, items, Boolean(symbolMode), "blocks", omNonTest, omTest, scanTruncated, budgetExceeded);
}

// --- Related files discovery (type: "related") ---

const EXT_CANDS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".json"];
const IDX_CANDS = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs", "__init__.py"];
const ESM_MAP: Record<string, string[]> = { ".js": [".ts", ".tsx", ".mts", ".cts"], ".jsx": [".tsx", ".ts"], ".mjs": [".mts", ".ts"], ".cjs": [".cts", ".ts"] };
const IMPORT_LINE_RE = /(?:^\s*(?:import|export|from|(?:pub(?:\([^)]*\))?\s+)?(?:use|mod)|#include)\b|\bfrom\s+['"]|\brequire\s*\(|\bimport\s*\()/;

const isRegFile = (p: string): Promise<boolean> => fs.stat(p).then((s) => s.isFile(), () => false);
const isInsideDir = (root: string, cand: string): boolean => {
  const rel = path.relative(root, cand);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

async function resolveLocalImport(spec: string, fromDir: string, cwd: string): Promise<string | null> {
  const cleaned = spec.trim().replace(/[?#].*$/, "");
  if (!cleaned) return null;
  const base = path.resolve(fromDir, cleaned);
  if (!isInsideDir(cwd, base)) return null;
  const cands = [base];
  const ext = path.extname(base).toLowerCase();
  if (ESM_MAP[ext]) for (const alt of ESM_MAP[ext]!) cands.push(`${base.slice(0, -ext.length)}${alt}`);
  if (!EXT_CANDS.includes(ext)) for (const s of EXT_CANDS) cands.push(`${base}${s}`);
  for (const idx of IDX_CANDS) cands.push(path.join(base, idx));
  for (const c of cands) if (isInsideDir(cwd, c) && (await isRegFile(c))) return c;
  return null;
}

function extractRelativeSpecifiers(content: string, ext: string): string[] {
  const specs = new Set<string>();
  if (ext === ".py" || ext === ".pyi") {
    for (const m of content.matchAll(/^[ \t]*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm)) {
      const pfx = m[1]!.length === 1 ? "." : Array(m[1]!.length - 1).fill("..").join("/");
      if (m[2]) specs.add(`${pfx}/${m[2].replace(/\./g, "/")}`);
      else for (const p of (m[3] || "").replace(/[()]/g, "").split(",")) {
        const id = p.trim().split(/\s+as\s+/)[0]?.trim();
        if (id && /^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) specs.add(`${pfx}/${id}`);
      }
    }
    return [...specs];
  }
  const clean = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  for (const re of [/\bfrom\s+['"](\.[^'"]+)['"]/g, /^[ \t]*import\s+['"](\.[^'"]+)['"]/g, /\b(?:import|require)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g, /^[ \t]*@import\s+['"](\.[^'"]+)['"]/g]) {
    for (const m of clean.matchAll(re)) if (m[1]) specs.add(m[1]);
  }
  if (C_EXTS.has(ext)) for (const m of clean.matchAll(/^[ \t]*#include\s+"([^"]+)"/gm)) if (m[1]) specs.add(m[1].startsWith(".") ? m[1] : `./${m[1]}`);
  return [...specs];
}

async function findLocalImports(targetAbs: string, cwd: string): Promise<string[]> {
  try {
    if ((await fs.stat(targetAbs)).size > MAX_FILE_BYTES) return [];
    const buf = await fs.readFile(targetAbs);
    if (isLikelyBinary(buf)) return [];
    const specs = extractRelativeSpecifiers(buf.toString("utf8"), path.extname(targetAbs).toLowerCase());
    const resolved = await Promise.all(specs.map((s) => resolveLocalImport(s, path.dirname(targetAbs), cwd)));
    return [...new Set(resolved.filter((p): p is string => Boolean(p && p !== targetAbs)).map((p) => toPosixPath(path.relative(cwd, p))))].sort();
  } catch { return []; }
}

async function findReverseImporters(
  targetAbs: string,
  relTarget: string,
  cwd: string,
  searchRoot: string,
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>,
): Promise<string[]> {
  const stem = path.posix.basename(relTarget, path.posix.extname(relTarget));
  const parent = path.posix.basename(path.posix.dirname(relTarget));
  const needle = (stem === "index" || stem === "__init__") && parent && parent !== "." ? parent : stem;
  if (!needle) return [];
  const files = await searchText(needle, searchRoot, 200).catch(() => [] as SmartFileMatches[]);
  const segRe = new RegExp(`(?:^|[./:'"\\\\\\s(])${escapeRegExp(needle)}(?:$|[./:'"\\\\\\s;,)])`);
  const importers = new Set<string>();
  await Promise.all(files.map(async (fm) => {
    if (fm.file === relTarget) return;
    const fromDir = path.dirname(path.resolve(cwd, fm.file));
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      const t = line.text.trim();
      if (!t || isCommentLine(t) || !IMPORT_LINE_RE.test(t)) continue;
      const relSpecs = [...t.matchAll(/['"](\.[^'"]+)['"]/g)].map((m) => m[1]!);
      if (relSpecs.length) {
        for (const sp of relSpecs) if ((await resolveLocalImport(sp, fromDir, cwd)) === targetAbs) { importers.add(fm.file); return; }
        continue;
      }
      if (/^from\s+\.+[A-Za-z0-9_.]*\s+import\s+/.test(t)) {
        for (const sp of extractRelativeSpecifiers(t, ".py")) if ((await resolveLocalImport(sp, fromDir, cwd)) === targetAbs) { importers.add(fm.file); return; }
        continue;
      }
      const quoted = [...t.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      if (quoted.length) { if (quoted.some((q) => segRe.test(q))) { importers.add(fm.file); return; } continue; }
      if (segRe.test(t)) { importers.add(fm.file); return; }
    }
  }));
  return [...importers].sort();
}

async function findMatchingTests(relTarget: string, cwd: string): Promise<string[]> {
  const dirRaw = path.posix.dirname(relTarget);
  const dir = dirRaw === "." ? "" : dirRaw;
  const stem = path.posix.basename(relTarget, path.posix.extname(relTarget));
  if (!stem) return [];
  const esc = escapeRegExp(stem);
  const stdRe = new RegExp(`^(?:${esc}\\.(?:test|spec)\\.[^.]+|test_${esc}\\.py|${esc}_test\\.go)$`, "i");
  const dunderRe = new RegExp(`^${esc}(?:\\.(?:test|spec))?\\.[^.]+$`, "i");
  const stripped = dir.replace(/^(?:src|lib|app|pkg)\//, "");
  const dirs = new Map<string, RegExp>();
  const add = (d: string, re: RegExp) => { const c = d.replace(/^\/+|\/+$/g, ""); if (!dirs.has(c)) dirs.set(c, re); };
  add(dir, stdRe);
  add(dir ? `${dir}/__tests__` : "__tests__", dunderRe);
  for (const root of ["test", "tests", "__tests__", "spec", "specs"]) {
    const re = root === "__tests__" ? dunderRe : stdRe;
    add(root, re);
    if (stripped && stripped !== dir) add(`${root}/${stripped}`, re);
    if (dir) add(`${root}/${dir}`, re);
  }
  const found = new Set<string>();
  const scan = async (relDir: string, re: RegExp): Promise<string[]> => {
    try {
      const ents = await fs.readdir(relDir ? path.resolve(cwd, relDir) : cwd, { withFileTypes: true });
      const subs: string[] = [];
      for (const e of ents) {
        if (e.isFile() && re.test(e.name)) {
          const rf = relDir ? `${relDir}/${e.name}` : e.name;
          if (rf !== relTarget) found.add(rf);
        } else if (e.isDirectory() && (relDir === "test" || relDir === "tests") && !e.name.startsWith(".")) subs.push(`${relDir}/${e.name}`);
      }
      return subs;
    } catch { return []; }
  };
  const extra = (await Promise.all([...dirs.entries()].map(([d, re]) => scan(d, re)))).flat().filter((d) => !dirs.has(d)).slice(0, 12);
  if (extra.length) await Promise.all(extra.map((d) => scan(d, stdRe)));
  return [...found].sort();
}

async function findGitCoChanges(relTarget: string, cwd: string, remainingMs: number): Promise<string[]> {
  const res = await execBinaryAsync(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "diff.external=", "-c", "gpg.program=false", "--no-pager", "log", "--no-ext-diff", "--no-textconv", "--relative", "--full-diff", "-n", "50", "--name-only", "--format=%x1e", "--", relTarget],
    { cwd, timeoutMs: Math.min(1_500, Math.max(250, remainingMs)), maxOutputBytes: 512 * 1024, env: withNonInteractiveGitEnv() },
  );
  if (res.error || res.timedOut || res.exitCode !== 0 || !res.stdout) return [];
  const chunks = res.stdout.split("\x1e").slice(1);
  if (!chunks.length) return [];
  const counts = new Map<string, number>();
  for (const chunk of chunks) {
    const seen = new Set<string>();
    for (const raw of chunk.split("\n")) {
      const f = raw.replace(/\r$/, "");
      if (!f || f === relTarget || seen.has(f)) continue;
      seen.add(f);
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }
  const out: string[] = [];
  for (const [f, cnt] of [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (out.length >= 5) break;
    const abs = path.resolve(cwd, f);
    if (isInsideDir(cwd, abs) && (await isRegFile(abs))) out.push(`${f} (${cnt}/${chunks.length})`);
  }
  return out;
}

export async function runRelatedQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  remainingMs: number;
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<RenderedSmartSection> {
  const { header, pattern, baseCwd, searchRoot, remainingMs, searchText } = params;
  const trimmed = pattern.trim();
  if (!trimmed) throw new Error("Related query 'pattern' must be a non-empty file path");

  let targetAbs = resolvePath(trimmed, baseCwd), cwd = baseCwd;
  if (!isInsideDir(cwd, targetAbs)) {
    const [rc, rt] = await Promise.all([fs.realpath(baseCwd), fs.realpath(targetAbs)]).catch(() => ["", ""]);
    if (!rc || !rt) throw new Error(`Target file does not exist or is outside cwd: ${trimmed}`);
    if (!isInsideDir(rc, rt)) throw new Error(`Target file must be inside cwd: ${trimmed}`);
    cwd = rc;
    targetAbs = rt;
  }
  const stat = await fs.stat(targetAbs).catch(() => null);
  if (!stat) throw new Error(`Target file does not exist: ${trimmed}`);
  if (!stat.isFile()) throw new Error(`Target path is a directory, expected a file: ${trimmed}`);

  const relTarget = toPosixPath(path.relative(cwd, targetAbs));
  const [imports, importedBy, tests, coChanges] = await Promise.all([
    findLocalImports(targetAbs, cwd),
    findReverseImporters(targetAbs, relTarget, cwd, searchRoot, searchText),
    findMatchingTests(relTarget, cwd),
    findGitCoChanges(relTarget, cwd, remainingMs),
  ]);
  const secs = [
    { label: "Imports:", items: imports },
    { label: "Imported by:", items: importedBy },
    { label: "Tests:", items: tests },
    { label: "Git co-change:", items: coChanges },
  ];

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fmt = (cnts: number[]): string => {
      const out = [header];
      for (let i = 0; i < secs.length; i++) {
        const s = secs[i]!;
        if (!s.items.length) { out.push(`${s.label} (none)`); continue; }
        out.push(s.label);
        for (let j = 0; j < cnts[i]!; j++) out.push(`  ${s.items[j]!}`);
        if (s.items.length > cnts[i]!) out.push(`  ... (+${s.items.length - cnts[i]!} more)`);
      }
      return out.join("\n");
    };
    const full = fmt(secs.map((s) => s.items.length));
    if (!bounded || (full.length <= cb && bLen(full) <= bb)) return full;
    const cnts = secs.map(() => 0);
    let best = fmt(cnts);
    if (best.length > cb || bLen(best) > bb) return null;
    for (let moved = true; moved; ) {
      moved = false;
      for (let i = 0; i < secs.length; i++) {
        if (cnts[i]! >= secs[i]!.items.length) continue;
        cnts[i]! += 1;
        const cand = fmt(cnts);
        if (cand.length <= cb && bLen(cand) <= bb) { best = cand; moved = true; }
        else cnts[i]! -= 1;
      }
    }
    return best;
  };
  return { text: render(Infinity, Infinity)!, customFit: render };
}
