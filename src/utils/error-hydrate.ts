import fs from "node:fs";
import path from "node:path";
import { detectUtf16Bom, hasUtf8Bom, toPosixPath } from "./fs-utils.js";
import { sliceSafeChars, stripAnsi } from "./output-filter.js";

export interface HydrateErrorContextOptions {
  cwd: string;
  maxExtraChars: number;
  maxExtraBytes?: number;
  maxSites?: number; // default 3
  contextRadius?: number; // default 2 (±2 lines)
}

interface CandidateSite {
  rawPath: string;
  line: number;
}

const MAX_SOURCE_FILE_BYTES = 512 * 1024;
const MAX_SOURCE_LINE_CHARS = 160;
const MIN_HYDRATE_BUDGET = 120;

// TypeScript / MSBuild: path(line,col): error ...  or  path(line): error ...
const PAREN_ERR_RE =
  /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^():\r\n]+?)\((\d+)(?:,\d+)?\)\s*:\s*(?:fatal\s+)?error\b/i;

// Colon-delimited: path:line:col: error ... | path:line: error ... | path:line:col - error ...
// Also accepts Go compiler (`foo.go:14:2: undefined: x`) and flake8/ruff (`foo.py:10:5: E501 ...`).
const COLON_ERR_RE =
  /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^:\r\n]+?):(\d+)(?::(\d+))?(?::|\s+-\s+)\s*(.+)$/;

// Python traceback: File "path", line N
const PY_TRACE_RE = /^\s*File\s+"([^"\r\n]+)",\s*line\s+(\d+)\b/;

function hasExistingCodeFrames(text: string): boolean {
  // Vitest / Jest / Babel / ESLint / Rust numbered pipe code frames: `  12 | code` or `> 12 | code`
  if (/^\s*(?:>\s*)?\d+\s*\|\s/m.test(text)) return true;
  // Rust `--> file:line:col` paired with ` |` gutter
  if (/^\s*-->\s+\S+:\d+:\d+/m.test(text) && /^\s*\d*\s*\|/m.test(text)) return true;
  // tsc --pretty source line + tilde underline (`12   const x = 1;\n     ~~~`)
  if (/^\s*\d+\s{2,}\S.*\r?\n\s+~{2,}\s*$/m.test(text)) return true;
  return false;
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function extractCandidateSites(failureText: string): CandidateSite[] {
  const candidates: CandidateSite[] = [];
  const lines = failureText.split(/\r?\n/);

  for (const line of lines) {
    if (!line.trim()) continue;

    let rawPath: string | null = null;
    let rawLine: string | null = null;

    const pyMatch = PY_TRACE_RE.exec(line);
    if (pyMatch) {
      rawPath = pyMatch[1]!;
      rawLine = pyMatch[2]!;
    } else {
      const parenMatch = PAREN_ERR_RE.exec(line);
      if (parenMatch) {
        rawPath = parenMatch[1]!;
        rawLine = parenMatch[2]!;
      } else {
        const colonMatch = COLON_ERR_RE.exec(line);
        if (colonMatch) {
          const candidatePath = colonMatch[1]!.trim();
          const hasCol = colonMatch[3] !== undefined;
          const msg = colonMatch[4]!;
          const isErrorMsg =
            /^(?:(?:fatal|syntax|type|runtime|parse|compile|build)\s+)?error\b/i.test(msg) ||
            /^(?:TS\d{4}|[EFW]\d{3,4})\b/.test(msg) ||
            (hasCol && /\.go$/i.test(candidatePath));
          if (isErrorMsg) {
            rawPath = candidatePath;
            rawLine = colonMatch[2]!;
          }
        }
      }
    }

    if (!rawPath || !rawLine) continue;
    const cleanedPath = rawPath.trim();
    if (
      !cleanedPath ||
      cleanedPath.includes("://") ||
      cleanedPath.includes("\0") ||
      cleanedPath.startsWith("-")
    ) {
      continue;
    }
    const lineNum = Number.parseInt(rawLine, 10);
    if (!Number.isSafeInteger(lineNum) || lineNum < 1) continue;
    candidates.push({ rawPath: cleanedPath, line: lineNum });
  }

  return candidates;
}

function formatSnippet(
  relPath: string,
  lines: string[],
  targetLine: number,
  radius: number,
): string {
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  const width = String(end).length;
  const out: string[] = [`@ ${relPath}:${start}-${end}`];
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === targetLine ? "> " : "  ";
    const num = String(ln).padStart(width, " ");
    let content = lines[ln - 1] ?? "";
    if (content.length > MAX_SOURCE_LINE_CHARS) {
      content = `${sliceSafeChars(content, MAX_SOURCE_LINE_CHARS - 3)}...`;
    }
    out.push(`${marker}${num}: ${content}`);
  }
  return out.join("\n");
}

export function hydrateErrorContext(
  failureText: string,
  options: HydrateErrorContextOptions,
): string | null {
  if (!failureText || !options?.cwd) return null;
  if (!Number.isFinite(options.maxExtraChars)) return null;
  const charCap = Math.trunc(options.maxExtraChars);
  if (charCap < MIN_HYDRATE_BUDGET) return null;

  const byteCap =
    options.maxExtraBytes !== undefined && Number.isFinite(options.maxExtraBytes)
      ? Math.trunc(options.maxExtraBytes)
      : Number.POSITIVE_INFINITY;
  if (byteCap < MIN_HYDRATE_BUDGET) return null;

  const cleanText = failureText.includes("\x1b") ? stripAnsi(failureText) : failureText;
  if (hasExistingCodeFrames(cleanText)) return null;

  const maxSites = Math.max(1, Math.min(10, Math.trunc(options.maxSites ?? 3)));
  const radius = Math.max(0, Math.min(5, Math.trunc(options.contextRadius ?? 2)));

  const cwdAbs = path.resolve(options.cwd);
  let cwdReal: string;
  try {
    cwdReal = fs.realpathSync(cwdAbs);
  } catch {
    return null;
  }

  const candidates = extractCandidateSites(cleanText);
  if (candidates.length === 0) return null;

  const fileLinesCache = new Map<string, string[] | null>();
  const seenKeys = new Set<string>();
  const resolvedSites: Array<{ relPath: string; lines: string[]; line: number }> = [];

  for (const cand of candidates) {
    if (resolvedSites.length >= maxSites) break;

    const candidateAbs = path.resolve(cwdAbs, cand.rawPath);
    if (!isInsideDir(candidateAbs, cwdAbs) && !isInsideDir(candidateAbs, cwdReal)) {
      continue;
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(candidateAbs);
    } catch {
      continue;
    }
    if (!isInsideDir(realPath, cwdReal)) continue;

    const dedupeKey = `${realPath}:${cand.line}`;
    if (seenKeys.has(dedupeKey)) continue;

    let fileLines = fileLinesCache.get(realPath);
    if (fileLines === undefined) {
      try {
        const stat = fs.statSync(realPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_FILE_BYTES) {
          fileLines = null;
        } else {
          const buf = fs.readFileSync(realPath);
          if (buf.includes(0) || detectUtf16Bom(buf)) {
            fileLines = null;
          } else {
            const text = (hasUtf8Bom(buf) ? buf.subarray(3) : buf)
              .toString("utf8")
              .replace(/\r\n/g, "\n");
            fileLines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
          }
        }
      } catch {
        fileLines = null;
      }
      fileLinesCache.set(realPath, fileLines);
    }

    if (!fileLines || cand.line < 1 || cand.line > fileLines.length) continue;

    seenKeys.add(dedupeKey);
    resolvedSites.push({
      relPath: toPosixPath(path.relative(cwdReal, realPath)),
      lines: fileLines,
      line: cand.line,
    });
  }

  if (resolvedSites.length === 0) return null;

  const prefix = "Source context:\n";
  const accepted: string[] = [];

  for (const site of resolvedSites) {
    const radii = accepted.length === 0 ? [radius, Math.min(1, radius), 0] : [radius];
    let fitted: string | null = null;
    for (const r of radii) {
      const snippet = formatSnippet(site.relPath, site.lines, site.line, r);
      const nextText = `${prefix}${accepted.concat(snippet).join("\n")}`;
      if (
        nextText.length <= charCap &&
        Buffer.byteLength(nextText, "utf8") <= byteCap
      ) {
        fitted = snippet;
        break;
      }
    }
    if (fitted) {
      accepted.push(fitted);
    }
  }

  if (accepted.length === 0) return null;
  const output = `${prefix}${accepted.join("\n")}`;
  if (output.length > charCap || Buffer.byteLength(output, "utf8") > byteCap) {
    return null;
  }
  return output;
}
