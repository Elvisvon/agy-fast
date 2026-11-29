import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CHECKPOINT_MAX_BATCHES = 20;
export const CHECKPOINT_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB
export const CHECKPOINT_MAX_BATCH_BYTES = 4 * 1024 * 1024; // 4 MiB
export const CHECKPOINT_FILENAME_RE = /^ckpt-\d+-[0-9a-f]+\.json$/;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);

export interface CheckpointFileEntry {
  absPath: string;
  relPath: string;
  existed: boolean;
  beforeBase64: string | null;
  afterSha256: string;
  mode: number | null;
  diff?: string;
}

export interface EditCheckpoint {
  version: 1;
  id: string;
  createdAt: string;
  cwd: string;
  files: CheckpointFileEntry[];
}

export interface CheckpointPlanInput {
  absPath: string;
  relPath: string;
  existed: boolean;
  originalBuffer: Buffer | null;
  newContent: string;
  originalMode: number | null;
  diffText?: string;
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

export function isCheckpointsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_CHECKPOINTS", platform)?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

function getHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    const up = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (up) return up;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const hp = getEnvValue(env, "HOMEPATH", platform);
    const dh = drive && hp ? `${drive}${hp}`.trim() : "";
    if (dh) return dh;
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home) return home;
  try {
    return os.homedir()?.trim() || null;
  } catch {
    return null;
  }
}

export function resolveCheckpointsDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (/[\r\n\0]/.test(customCache)) return null;
    return path.join(path.resolve(customCache), "checkpoints");
  }
  const home = getHomeDir(env, platform);
  if (!home || /[\r\n\0]/.test(home)) return null;
  return path.join(path.resolve(home), ".gemini", "cache", "agy-fast", "checkpoints");
}

function ensurePrivateDir(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") return false;
    try {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dirPath);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(dirPath, 0o700);
        } catch {
          // ignore on unsupported filesystems
        }
      }
      return true;
    } catch {
      return false;
    }
  }
}

function rotateCheckpoints(dir: string): void {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && CHECKPOINT_FILENAME_RE.test(e.name))
      .map((e) => {
        const full = path.join(dir, e.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.lstatSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name: e.name, full, mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

    const excess = entries.length - CHECKPOINT_MAX_BATCHES;
    for (let i = 0; i < excess; i++) {
      try {
        fs.unlinkSync(entries[i]!.full);
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // fail-open
  }
}

export function saveEditCheckpoint(params: {
  cwd: string;
  plans: CheckpointPlanInput[];
  env?: NodeJS.ProcessEnv;
}): string | null {
  const env = params.env ?? process.env;
  if (!isCheckpointsEnabled(env) || params.plans.length === 0) return null;
  const dir = resolveCheckpointsDir(env);
  if (!dir || !ensurePrivateDir(dir)) return null;

  let totalPayloadBytes = 0;
  const files: CheckpointFileEntry[] = [];
  for (const p of params.plans) {
    const beforeBuf = p.existed ? p.originalBuffer : null;
    if (beforeBuf && beforeBuf.length > CHECKPOINT_MAX_FILE_BYTES) {
      return null; // skip oversized binary/huge-file batch rather than partial checkpoint
    }
    const afterBuf = Buffer.from(p.newContent, "utf8");
    const entryBytes = (beforeBuf?.length ?? 0) + (p.diffText?.length ?? 0);
    totalPayloadBytes += entryBytes;
    if (totalPayloadBytes > CHECKPOINT_MAX_BATCH_BYTES) {
      return null;
    }
    files.push({
      absPath: p.absPath,
      relPath: p.relPath,
      existed: p.existed,
      beforeBase64: beforeBuf ? beforeBuf.toString("base64") : null,
      afterSha256: crypto.createHash("sha256").update(afterBuf).digest("hex"),
      mode: p.originalMode,
      ...(p.diffText ? { diff: p.diffText } : {}),
    });
  }

  const now = Date.now();
  const suffix = crypto.randomBytes(4).toString("hex");
  const id = `ckpt-${now}-${suffix}`;
  const checkpoint: EditCheckpoint = {
    version: 1,
    id,
    createdAt: new Date(now).toISOString(),
    cwd: params.cwd,
    files,
  };

  const targetPath = path.join(dir, `${id}.json`);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${suffix}.json`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(checkpoint, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, targetPath);
    rotateCheckpoints(dir);
    return id;
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    return null;
  }
}
