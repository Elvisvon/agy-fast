#!/usr/bin/env node
/**
 * agy-fast Deterministic Quality + Signal-Density Micro-Benchmark Harness
 *
 * Exercises compiled production artifacts (`dist/mcp-server.mjs` and
 * `dist/session-start.mjs`) over stdio MCP JSON-RPC with zero external deps.
 * Completes deterministically in < 5s across 6 core gates plus auto-detected
 * probes for emerging capabilities (`symbol`, `related`, `enclosing`,
 * `skeleton`, `{changed_tests}`, export impact hint, inline error hydration).
 *
 * Usage:
 *   node scripts/quality-benchmark.mjs [--json] [--mcp-server=<path>] [--session-start=<path>]
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const argv = process.argv.slice(2);
const JSON_MODE = argv.includes("--json");
const MCP_SERVER_PATH = path.resolve(
  REPO_ROOT,
  argv.find((a) => a.startsWith("--mcp-server="))?.slice("--mcp-server=".length) ||
    path.join("dist", "mcp-server.mjs"),
);
const SESSION_START_PATH = path.resolve(
  REPO_ROOT,
  argv.find((a) => a.startsWith("--session-start="))?.slice("--session-start=".length) ||
    path.join("dist", "session-start.mjs"),
);
const RULES_PATH = path.join(REPO_ROOT, "rules", "AGENTS.md");

const MAX_BUNDLE_BYTES = 512 * 1024;
const MAX_TOOL_SCHEMA_BYTES = 1280;
const MAX_RULE_BYTES = 24_000;
const MAX_INLINE_BYTES = 8_800;
const MAX_SNAPSHOT_BYTES = 1500;
const MAX_SESSION_START_MS = 200;

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function escapeMd(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency Stdio MCP JSON-RPC Client
// ---------------------------------------------------------------------------

class McpBenchClient {
  constructor(serverPath, envOverrides = {}) {
    this.serverPath = serverPath;
    this.envOverrides = envOverrides;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rawBuf = Buffer.alloc(0);
    this.stderrBuf = "";
  }

  async start() {
    const env = { ...process.env, ...this.envOverrides };
    delete env.AGY_FAST_TOOLS;
    delete env.AGY_FAST_CHECKPOINTS;
    delete env.AGY_FAST_SCHEMA_COMPAT;
    delete env.NODE_USE_ENV_PROXY;

    this.child = spawn(process.execPath, [this.serverPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.on("data", (d) => {
      this.stderrBuf += d.toString("utf8");
    });
    this.child.stdout.on("data", (chunk) => {
      this.rawBuf = Buffer.concat([this.rawBuf, chunk]);
      this.#drain();
    });
    this.child.on("exit", (code, sig) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(
          new Error(`MCP server exited unexpectedly (code=${code}, sig=${sig}): ${this.stderrBuf}`),
        );
      }
      this.pending.clear();
    });

    const init = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "quality-benchmark", version: "1.0.0" },
    });
    if (init.error || init.result?.serverInfo?.name !== "agy-fast") {
      throw new Error(`MCP initialize failed: ${JSON.stringify(init)}`);
    }
    this.notify("notifications/initialized", {});
    return init.result;
  }

  #drain() {
    while (this.rawBuf.length > 0) {
      const nl = this.rawBuf.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.rawBuf.subarray(0, nl).toString("utf8").trim();
      this.rawBuf = this.rawBuf.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const items = Array.isArray(msg) ? msg : [msg];
      for (const item of items) {
        const waiter = this.pending.get(item.id);
        if (waiter) {
          this.pending.delete(item.id);
          waiter.resolve(item);
        }
      }
    }
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (id=${id})`));
      }, 15_000);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async listTools() {
    const res = await this.request("tools/list", {});
    if (res.error) throw new Error(`tools/list error: ${JSON.stringify(res.error)}`);
    return res.result?.tools ?? [];
  }

  async callTool(name, args) {
    const t0 = performance.now();
    const res = await this.request("tools/call", { name, arguments: args });
    const ms = round1(performance.now() - t0);
    if (res.error) {
      return {
        text: `JSON-RPC error: ${JSON.stringify(res.error)}`,
        isError: true,
        rpcError: true,
        ms,
        bytes: 0,
      };
    }
    const text = res.result?.content?.[0]?.text ?? "";
    return {
      text,
      isError: Boolean(res.result?.isError),
      rpcError: false,
      ms,
      bytes: utf8Bytes(text),
    };
  }

  async close() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    });
  }
}

function runSessionStartHook(scriptPath, payloadObj, extraEnv = {}) {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
    for (const k of [
      "ANTIGRAVITY_LS_VERSION",
      "ANTIGRAVITY_APP_DATA_DIR",
      "AGY_FAST_HOST",
      "AGY_FAST_EDITS_FORMAT",
      "AGY_FAST_TOOL_LOADING",
      "AGY_FAST_CACHE_DIR",
      "NODE_USE_ENV_PROXY",
    ]) {
      delete env[k];
    }
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }

    const child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const ms = round1(performance.now() - t0);
      let message = null;
      let parseError = null;
      try {
        const parsed = JSON.parse(stdout);
        message = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? null;
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
      resolve({
        code,
        stdout,
        stderr,
        ms,
        message,
        bytes: typeof message === "string" ? utf8Bytes(message) : 0,
        parseError,
      });
    });
    child.stdin.end(JSON.stringify(payloadObj));
  });
}

// ---------------------------------------------------------------------------
// Gate 1: Budget & Schema Gate
// ---------------------------------------------------------------------------

async function runGate1BudgetAndSchema(tools) {
  const [bundleStat, rulesStat, repoSnap] = await Promise.all([
    fs.stat(MCP_SERVER_PATH),
    fs.stat(RULES_PATH),
    runSessionStartHook(SESSION_START_PATH, {
      workspacePaths: [REPO_ROOT],
      hookEventName: "SessionStart",
    }),
  ]);

  const toolSizes = {};
  let maxToolBytes = 0;
  const oversizedTools = [];
  for (const tool of tools) {
    const b = utf8Bytes(JSON.stringify(tool));
    toolSizes[tool.name] = b;
    if (b > maxToolBytes) maxToolBytes = b;
    if (b > MAX_TOOL_SCHEMA_BYTES) {
      oversizedTools.push(`${tool.name}=${b}B`);
    }
  }

  const checks = {
    bundleUnder512KB: bundleStat.size <= MAX_BUNDLE_BYTES,
    allToolsUnder1280B: tools.length > 0 && oversizedTools.length === 0,
    rulesUnder24KB: rulesStat.size <= MAX_RULE_BYTES,
    sessionStartUnder1500B:
      repoSnap.code === 0 &&
      typeof repoSnap.message === "string" &&
      repoSnap.bytes > 0 &&
      repoSnap.bytes <= MAX_SNAPSHOT_BYTES &&
      !hasLoneSurrogate(repoSnap.message),
  };

  const pass = Object.values(checks).every(Boolean);
  const failures = [];
  if (!checks.bundleUnder512KB) {
    failures.push(`mcp-server.mjs ${(bundleStat.size / 1024).toFixed(1)}KB > 512KB`);
  }
  if (!checks.allToolsUnder1280B) {
    failures.push(`oversized tool schema(s): ${oversizedTools.join(", ") || "0 tools"}`);
  }
  if (!checks.rulesUnder24KB) {
    failures.push(`rules/AGENTS.md ${rulesStat.size}B > ${MAX_RULE_BYTES}B`);
  }
  if (!checks.sessionStartUnder1500B) {
    failures.push(`SessionStart invalid or ${repoSnap.bytes}B > ${MAX_SNAPSHOT_BYTES}B`);
  }

  return {
    id: "budget_schema",
    name: "1. Budget & Schema Gate",
    pass,
    metrics: {
      mcpServerKB: round1(bundleStat.size / 1024),
      mcpServerBytes: bundleStat.size,
      toolCount: tools.length,
      maxToolSchemaBytes: maxToolBytes,
      toolSizes,
      rulesBytes: rulesStat.size,
      repoSnapshotBytes: repoSnap.bytes,
      repoSnapshotMs: repoSnap.ms,
    },
    summaryMetric: `bundle ${round1(bundleStat.size / 1024)}KB/512KB, maxSchema ${maxToolBytes}B/1280B, rules ${round1(rulesStat.size / 1024)}KB, snap ${repoSnap.bytes}B (${repoSnap.ms}ms)`,
    notes: pass ? "All size & schema budgets green" : failures.join("; "),
  };
}

// ---------------------------------------------------------------------------
// Gate 2: Search Truncation Recall (`batch_search`) + Optional Probes
// ---------------------------------------------------------------------------

async function runGate2SearchRecall(client, toolsByName, benchRoot) {
  const dir = path.join(benchRoot, "g2-search");
  const srcDir = path.join(dir, "src");
  await fs.mkdir(srcDir, { recursive: true });

  // 14 consumer modules + 1 definition module named alphabetically LAST (`z_core_def.ts`)
  const writes = [];
  for (let i = 1; i <= 14; i++) {
    const id = String(i).padStart(2, "0");
    const lines = [
      `import { computeOrderTotal, type OrderLineItem } from "./z_core_def.js";`,
      `export function handleOrderBatch_${id}(items: OrderLineItem[]): number {`,
      `  const subtotal = computeOrderTotal(items);`,
      ...Array.from(
        { length: 6 },
        (_, k) =>
          `  const trace_${k} = "SIGNAL_ANCHOR_TOKEN batch=${id} step=${k} payload_padding_for_budget_truncation_${id}_${k}";`,
      ),
      `  return subtotal + trace_0.length;`,
      `}`,
      "",
    ];
    writes.push(fs.writeFile(path.join(srcDir, `mod_${id}.ts`), lines.join("\n"), "utf8"));
  }

  const defLines = [
    `export interface OrderLineItem {`,
    `  sku: string;`,
    `  price: number;`,
    `}`,
    `export function computeOrderTotal(items: OrderLineItem[]): number {`,
    `  let total = 0;`,
    `  for (const item of items) {`,
    `    total += item.price;`,
    `  }`,
    `  const probe = "INNER_ENCLOSING_PROBE";`,
    ...Array.from(
      { length: 6 },
      (_, k) =>
        `  const defTrace_${k} = "SIGNAL_ANCHOR_TOKEN core_def step=${k} payload_padding_for_budget_truncation_def_${k}";`,
    ),
    `  return total + probe.length + defTrace_0.length;`,
    `}`,
    "",
  ];
  writes.push(fs.writeFile(path.join(srcDir, "z_core_def.ts"), defLines.join("\n"), "utf8"));
  await Promise.all(writes);

  // Core gate: trigger truncation across 15 files and verify omitted-files tail index + @L hints
  const truncRes = await client.callTool("batch_search", {
    cwd: dir,
    maxChars: 2200,
    queries: [{ type: "text", pattern: "SIGNAL_ANCHOR_TOKEN", maxResults: 200 }],
  });

  const shownFiles = [...truncRes.text.matchAll(/^src\/[\w.-]+\.ts$/gm)].map((m) => m[0]);
  const moreMatch = /\.\.\.\s*\[more files:\s*([^\]]+)\]/.exec(truncRes.text);
  const moreBody = moreMatch?.[1] ?? "";
  const namedOmittedFiles = [...moreBody.matchAll(/(src\/[\w.-]+\.ts)\s*\(\d+\)/g)].map(
    (m) => m[1],
  );
  const lineHintCount = (moreBody.match(/@L\d+/g) ?? []).length;
  const uniqueRecalled = new Set([...shownFiles, ...namedOmittedFiles]);
  const recallPct = round1((uniqueRecalled.size / 15) * 100);

  const checks = {
    noError: !truncRes.isError,
    withinBudget: truncRes.bytes <= MAX_INLINE_BYTES && !hasLoneSurrogate(truncRes.text),
    hasTailIndex: Boolean(moreMatch),
    namesUnshownFiles: namedOmittedFiles.length >= 1,
    hasLineHints: lineHintCount >= 1,
    highRecall: uniqueRecalled.size >= 10,
  };
  const pass = Object.values(checks).every(Boolean);
  const failures = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);

  // Optional emerging probes auto-detected from tools/list schema
  const optionalProbes = [];
  const searchTool = toolsByName.get("batch_search");
  const queryProps = searchTool?.inputSchema?.properties?.queries?.items?.properties ?? {};
  const typeEnum = Array.isArray(queryProps?.type?.enum) ? queryProps.type.enum : [];

  // Probe 2a: definition-first `symbol` query vs raw `text`
  if (typeEnum.includes("symbol")) {
    const [symRes, txtRes] = await Promise.all([
      client.callTool("batch_search", {
        cwd: dir,
        queries: [{ type: "symbol", pattern: "computeOrderTotal" }],
      }),
      client.callTool("batch_search", {
        cwd: dir,
        queries: [{ type: "text", pattern: "computeOrderTotal" }],
      }),
    ]);
    const extractOrder = (out) => {
      const seen = [];
      for (const m of out.matchAll(/(?:^|[\s`[\]()])(src\/[\w.-]+\.ts)\b/gm)) {
        if (!seen.includes(m[1])) seen.push(m[1]);
      }
      return seen;
    };
    const symFiles = extractOrder(symRes.text);
    const txtFiles = extractOrder(txtRes.text);
    const symRank = symFiles.indexOf("src/z_core_def.ts") + 1;
    const txtRank = txtFiles.indexOf("src/z_core_def.ts") + 1;
    const ok = !symRes.isError && symRank === 1 && symRes.bytes <= MAX_INLINE_BYTES;
    optionalProbes.push({
      id: "search_symbol_def_first",
      name: "batch_search `symbol` def-first",
      status: ok ? "PASS" : "FAIL",
      metrics: { symRank, textRank: txtRank || null, bytes: symRes.bytes, ms: symRes.ms },
      detail: `def rank: symbol=#${symRank || "?"} vs text=#${txtRank || "omitted"}`,
    });
  } else {
    optionalProbes.push({
      id: "search_symbol_def_first",
      name: "batch_search `symbol` def-first",
      status: "SKIP",
      metrics: {},
      detail: "Not registered in tools/list",
    });
  }

  // Probe 2b: `related` file graph query
  if (typeEnum.includes("related")) {
    const relRes = await client.callTool("batch_search", {
      cwd: dir,
      queries: [{ type: "related", pattern: "src/z_core_def.ts" }],
    });
    const linked = (relRes.text.match(/mod_\d+\.ts/g) ?? []).length;
    const ok = !relRes.isError && linked >= 1 && relRes.bytes <= MAX_INLINE_BYTES;
    optionalProbes.push({
      id: "search_related",
      name: "batch_search `related`",
      status: ok ? "PASS" : "FAIL",
      metrics: { linkedModules: linked, bytes: relRes.bytes, ms: relRes.ms },
      detail: `${linked} related module hit(s) in ${relRes.ms}ms`,
    });
  } else {
    optionalProbes.push({
      id: "search_related",
      name: "batch_search `related`",
      status: "SKIP",
      metrics: {},
      detail: "Not registered in tools/list",
    });
  }

  // Probe 2c: `enclosing` block recall
  const topSearchProps = searchTool?.inputSchema?.properties ?? {};
  const hasQueryEnclosing = Object.prototype.hasOwnProperty.call(queryProps, "enclosing");
  const hasTopEnclosing = Object.prototype.hasOwnProperty.call(topSearchProps, "enclosing");
  if (hasQueryEnclosing || hasTopEnclosing) {
    const [encRes, rawRes] = await Promise.all([
      client.callTool(
        "batch_search",
        hasQueryEnclosing
          ? {
              cwd: dir,
              queries: [{ type: "text", pattern: "INNER_ENCLOSING_PROBE", enclosing: true }],
            }
          : {
              cwd: dir,
              enclosing: true,
              queries: [{ type: "text", pattern: "INNER_ENCLOSING_PROBE" }],
            },
      ),
      client.callTool("batch_search", {
        cwd: dir,
        queries: [{ type: "text", pattern: "INNER_ENCLOSING_PROBE" }],
      }),
    ]);
    const encHasFn = /computeOrderTotal/.test(encRes.text);
    const rawHasFn = /computeOrderTotal/.test(rawRes.text);
    const ok = !encRes.isError && encHasFn && encRes.bytes <= MAX_INLINE_BYTES;
    optionalProbes.push({
      id: "search_enclosing",
      name: "batch_search `enclosing` recall",
      status: ok ? "PASS" : "FAIL",
      metrics: { enclosingHasFn: encHasFn, rawHasFn, bytes: encRes.bytes, ms: encRes.ms },
      detail: `enclosing fn surfaced=${encHasFn} (baseline=${rawHasFn})`,
    });
  } else {
    optionalProbes.push({
      id: "search_enclosing",
      name: "batch_search `enclosing` recall",
      status: "SKIP",
      metrics: {},
      detail: "Not registered in tools/list",
    });
  }

  return {
    gate: {
      id: "search_truncation_recall",
      name: "2. Search Truncation Recall",
      pass,
      metrics: {
        totalFiles: 15,
        shownFiles: shownFiles.length,
        namedOmittedFiles: namedOmittedFiles.length,
        recalledFiles: uniqueRecalled.size,
        recallPct,
        lineHintCount,
        bytes: truncRes.bytes,
        ms: truncRes.ms,
      },
      summaryMetric: `recall ${uniqueRecalled.size}/15 (${recallPct}%), ${namedOmittedFiles.length} omitted named, ${lineHintCount} @L hints, ${truncRes.bytes}B`,
      notes: pass ? "Tail index + @L hints within budget" : `Failed: ${failures.join(", ")}`,
    },
    optionalProbes,
  };
}

// ---------------------------------------------------------------------------
// Gate 3: Outline & Skeleton Compression (`quick_outline`) + Optional Probe
// ---------------------------------------------------------------------------

async function runGate3OutlineCompression(client, toolsByName, benchRoot) {
  const dir = path.join(benchRoot, "g3-outline");
  const srcDir = path.join(dir, "src");
  await fs.mkdir(srcDir, { recursive: true });

  // Build deterministic ~300-line TypeScript module
  const moduleLines = [
    `export interface OrderRecord {`,
    `  id: string;`,
    `  customerId: string;`,
    `  subtotalCents: number;`,
    `  taxCents: number;`,
    `  currency: string;`,
    `}`,
    `export interface DiscountRule {`,
    `  code: string;`,
    `  percentOff: number;`,
    `  minSubtotalCents: number;`,
    `}`,
    `export type PricingMode = "standard" | "vip" | "wholesale";`,
    ``,
    `export class OrderPricingEngine {`,
    `  private readonly rules: DiscountRule[];`,
    `  constructor(rules: DiscountRule[]) {`,
    `    this.rules = [...rules];`,
    `  }`,
  ];

  const methodNames = [
    "calculateSubtotal",
    "applyDiscountRule",
    "estimateShippingFee",
    "computeRegionalTax",
    "validateCreditLimit",
    "finalizeInvoicePayload",
  ];
  for (let m = 0; m < methodNames.length; m++) {
    moduleLines.push(`  public ${methodNames[m]}(order: OrderRecord, mode: PricingMode): number {`);
    moduleLines.push(`    let acc = order.subtotalCents + ${m + 1};`);
    for (let s = 0; s < 29; s++) {
      moduleLines.push(
        `    const step_${m}_${s} = mode === "vip" ? acc + ${s} : acc + ${(s % 5) + 1};`,
      );
    }
    moduleLines.push(`    return acc + step_${m}_28 + order.taxCents;`);
    moduleLines.push(`  }`);
  }
  moduleLines.push(`}`);
  moduleLines.push(``);

  for (let h = 1; h <= 4; h++) {
    moduleLines.push(`export function formatOrderSummary_${h}(order: OrderRecord): string {`);
    for (let s = 0; s < 18; s++) {
      moduleLines.push(`  const part_${h}_${s} = \`\${order.id}-\${order.currency}-${s}\`;`);
    }
    moduleLines.push(`  return part_${h}_17;`);
    moduleLines.push(`}`);
  }
  moduleLines.push("");

  const moduleText = moduleLines.join("\n");
  const fullBytes = utf8Bytes(moduleText);
  const fullLineCount = moduleLines.length - 1;

  // Build 240-line sparse/macro-style file to trigger low-density self-audit
  const sparseText =
    Array.from(
      { length: 240 },
      (_, i) => `registerDynamicEndpoint("/v1/items/${i}", () => ({ ok: true, seq: ${i} }));`,
    ).join("\n") + "\n";

  await Promise.all([
    fs.writeFile(path.join(srcDir, "order-engine.ts"), moduleText, "utf8"),
    fs.writeFile(path.join(srcDir, "sparse-macro.ts"), sparseText, "utf8"),
  ]);

  const [outlineRes, sparseRes] = await Promise.all([
    client.callTool("quick_outline", { cwd: dir, paths: ["src/order-engine.ts"] }),
    client.callTool("quick_outline", { cwd: dir, paths: ["src/sparse-macro.ts"] }),
  ]);

  const compressionRatio = round1(fullBytes / Math.max(1, outlineRes.bytes));
  const hasCoreSymbols =
    /OrderRecord/.test(outlineRes.text) &&
    /OrderPricingEngine/.test(outlineRes.text) &&
    /formatOrderSummary_4/.test(outlineRes.text);
  const hasLowDensityAudit = /\[low outline density:/i.test(sparseRes.text);

  const checks = {
    outlineOk: !outlineRes.isError && outlineRes.bytes <= MAX_INLINE_BYTES && !hasLoneSurrogate(outlineRes.text),
    symbolRecall: hasCoreSymbols,
    strongCompression: outlineRes.bytes < fullBytes * 0.3,
    sparseAuditOk: !sparseRes.isError && hasLowDensityAudit,
  };
  const pass = Object.values(checks).every(Boolean);
  const failures = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);

  // Optional probe: `skeleton` mode/flag on quick_outline or read_slices
  const optionalProbes = [];
  const qoProps = toolsByName.get("quick_outline")?.inputSchema?.properties ?? {};
  const rsProps = toolsByName.get("read_slices")?.inputSchema?.properties ?? {};

  let skelCall = null;
  if (Array.isArray(qoProps?.mode?.enum) && qoProps.mode.enum.includes("skeleton")) {
    skelCall = () =>
      client.callTool("quick_outline", {
        cwd: dir,
        paths: ["src/order-engine.ts"],
        mode: "skeleton",
      });
  } else if (Array.isArray(qoProps?.format?.enum) && qoProps.format.enum.includes("skeleton")) {
    skelCall = () =>
      client.callTool("quick_outline", {
        cwd: dir,
        paths: ["src/order-engine.ts"],
        format: "skeleton",
      });
  } else if (Object.prototype.hasOwnProperty.call(qoProps, "skeleton")) {
    skelCall = () =>
      client.callTool("quick_outline", {
        cwd: dir,
        paths: ["src/order-engine.ts"],
        skeleton: true,
      });
  } else if (Array.isArray(rsProps?.mode?.enum) && rsProps.mode.enum.includes("skeleton")) {
    skelCall = () =>
      client.callTool("read_slices", {
        cwd: dir,
        outlines: ["src/order-engine.ts"],
        mode: "skeleton",
      });
  } else if (Object.prototype.hasOwnProperty.call(rsProps, "skeletons")) {
    skelCall = () =>
      client.callTool("read_slices", {
        cwd: dir,
        skeletons: ["src/order-engine.ts"],
      });
  } else if (Object.prototype.hasOwnProperty.call(rsProps, "skeleton")) {
    skelCall = () =>
      client.callTool("read_slices", {
        cwd: dir,
        outlines: ["src/order-engine.ts"],
        skeleton: true,
      });
  }

  if (skelCall) {
    const skelRes = await skelCall();
    const skelRatio = round1(fullBytes / Math.max(1, skelRes.bytes));
    const ok =
      !skelRes.isError &&
      skelRes.bytes > 0 &&
      skelRes.bytes < fullBytes &&
      skelRes.bytes <= MAX_INLINE_BYTES &&
      /OrderPricingEngine/.test(skelRes.text);
    optionalProbes.push({
      id: "outline_skeleton",
      name: "`skeleton` compression",
      status: ok ? "PASS" : "FAIL",
      metrics: {
        fullBytes,
        outlineBytes: outlineRes.bytes,
        skeletonBytes: skelRes.bytes,
        skeletonRatio: skelRatio,
        ms: skelRes.ms,
      },
      detail: `full ${fullBytes}B -> skeleton ${skelRes.bytes}B (${skelRatio}x) vs outline ${outlineRes.bytes}B (${compressionRatio}x)`,
    });
  } else {
    optionalProbes.push({
      id: "outline_skeleton",
      name: "`skeleton` compression",
      status: "SKIP",
      metrics: {},
      detail: "Not registered in tools/list",
    });
  }

  return {
    gate: {
      id: "outline_compression",
      name: "3. Outline & Sparse Self-Audit",
      pass,
      metrics: {
        lines: fullLineCount,
        fullBytes,
        outlineBytes: outlineRes.bytes,
        compressionRatio,
        lowDensityTriggered: hasLowDensityAudit,
        ms: round1(outlineRes.ms + sparseRes.ms),
      },
      summaryMetric: `${fullLineCount}L: ${fullBytes}B -> ${outlineRes.bytes}B (${compressionRatio}x), sparse self-audit=${hasLowDensityAudit}`,
      notes: pass ? "High compression + low-density guard active" : `Failed: ${failures.join(", ")}`,
    },
    optionalProbes,
  };
}

// ---------------------------------------------------------------------------
// Gate 4: Edit Reliability & Safety (`apply_edits`) + Optional Probes
// ---------------------------------------------------------------------------

async function runGate4EditReliability(client, toolsByName, benchRoot, ckptCacheDir) {
  const dir = path.join(benchRoot, "g4-edits");
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "test"), { recursive: true });

  await Promise.all([
    fs.writeFile(
      path.join(dir, "src", "service.ts"),
      [
        `export function calcFee(amount: number): number {   `,
        `  return amount * 0.05;  `,
        `}`,
        ``,
        `export class FeeEngine {`,
        `    apply(x: number): number {`,
        `        const base = x;`,
        `        return base;`,
        `    }`,
        `}`,
        ``,
        `export function exportedHelper(v: number): number {`,
        `  return v + 1;`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    ),
    fs.writeFile(
      path.join(dir, "src", "consumer.ts"),
      [
        `import { exportedHelper, calcFee } from "./service.js";`,
        `export function runConsumer(n: number): number {`,
        `  return exportedHelper(n) + calcFee(n);`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    ),
    fs.writeFile(
      path.join(dir, "test", "service.test.ts"),
      `import { calcFee } from "../src/service.js";\nconsole.log(calcFee(10));\n`,
      "utf8",
    ),
    fs.writeFile(path.join(dir, "config.json"), '{"enabled": true}\n', "utf8"),
  ]);

  // 4a. Trailing-whitespace + uniform-indent auto-recovery
  const recoverRes = await client.callTool("apply_edits", {
    cwd: dir,
    edits: [
      {
        path: "src/service.ts",
        hunks: [
          {
            target: "export function calcFee(amount: number): number {\n  return amount * 0.05;\n}",
            replacement: "export function calcFee(amount: number): number {\n  return amount * 0.07;\n}",
          },
          {
            target: "  apply(x: number): number {\n      const base = x;\n      return base;\n  }",
            replacement:
              "  apply(x: number): number {\n      const base = x;\n      return base + 1;\n  }",
          },
        ],
      },
    ],
  });
  const updatedService = await fs.readFile(path.join(dir, "src", "service.ts"), "utf8");
  const wsRecovered =
    !recoverRes.isError &&
    /auto-ws/.test(recoverRes.text) &&
    /auto-indented/.test(recoverRes.text) &&
    updatedService.includes("        return base + 1;");

  // 4b. Broken .json syntax sentinel
  const syntaxRes = await client.callTool("apply_edits", {
    cwd: dir,
    edits: [
      {
        path: "config.json",
        hunks: [{ target: '{"enabled": true}', replacement: '{"enabled": true,}' }],
      },
    ],
  });
  const syntaxWarned = !syntaxRes.isError && /\[syntax warning:/i.test(syntaxRes.text);

  // 4c. bestEffort [ACTION REQUIRED]
  const beRes = await client.callTool("apply_edits", {
    cwd: dir,
    bestEffort: true,
    edits: [
      {
        path: "config.json",
        hunks: [{ target: '{"enabled": true,}', replacement: '{"enabled": false}' }],
      },
      {
        path: "src/service.ts",
        hunks: [{ target: "MISSING_TARGET_QUALITY_BENCH", replacement: "nope" }],
      },
    ],
  });
  const actionRequired = beRes.isError && /\[ACTION REQUIRED\] Failed/.test(beRes.text);

  // 4d. Checkpoint creation verification in isolated cache dir
  const ckptDir = path.join(ckptCacheDir, "checkpoints");
  let ckptCount = 0;
  let ckptValid = false;
  try {
    const ckptFiles = (await fs.readdir(ckptDir)).filter((n) =>
      /^ckpt-\d+-[0-9a-f]+\.json$/.test(n),
    );
    ckptCount = ckptFiles.length;
    if (ckptFiles.length > 0) {
      const sample = JSON.parse(await fs.readFile(path.join(ckptDir, ckptFiles[0]), "utf8"));
      ckptValid = sample?.version === 1 && Array.isArray(sample?.files) && sample.files.length >= 1;
    }
  } catch {
    ckptValid = false;
  }

  const checks = {
    wsAndIndentAutoRecovery: wsRecovered,
    brokenJsonSyntaxSentinel: syntaxWarned,
    bestEffortActionRequired: actionRequired,
    checkpointCreated: ckptValid,
    inlineSafe:
      recoverRes.bytes <= MAX_INLINE_BYTES &&
      syntaxRes.bytes <= MAX_INLINE_BYTES &&
      beRes.bytes <= MAX_INLINE_BYTES,
  };
  const pass = Object.values(checks).every(Boolean);
  const failures = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);

  // Optional probes: export impact hint & `{changed_tests}` placeholder
  const optionalProbes = [];
  const applyDesc = toolsByName.get("apply_edits")?.description ?? "";

  // Probe 4e: Export signature impact hint
  const impactRes = await client.callTool("apply_edits", {
    cwd: dir,
    edits: [
      {
        path: "src/service.ts",
        hunks: [
          {
            target: "export function exportedHelper(v: number): number {",
            replacement: "export function exportedHelper(v: number, tax = 0): number {",
          },
        ],
      },
    ],
  });
  const impactMentioned = /impact\s*hint|consumer\.ts/i.test(impactRes.text);
  if (impactMentioned || /impact/i.test(applyDesc)) {
    optionalProbes.push({
      id: "edit_export_impact_hint",
      name: "apply_edits export impact hint",
      status: !impactRes.isError && impactMentioned ? "PASS" : "FAIL",
      metrics: { detected: impactMentioned, ms: impactRes.ms },
      detail: impactMentioned ? "Surfaced downstream consumer hint" : "Expected impact hint not emitted",
    });
  } else {
    optionalProbes.push({
      id: "edit_export_impact_hint",
      name: "apply_edits export impact hint",
      status: "SKIP",
      metrics: {},
      detail: "Not active in current build",
    });
  }

  // Probe 4f: `{changed_tests}` verify substitution
  const echoTestsCmd = `${JSON.stringify(process.execPath)} -e "console.log('CHANGED_TESTS=' + process.argv.slice(1).join(','))" -- {changed_tests}`;
  const ctRes = await client.callTool("apply_edits", {
    cwd: dir,
    edits: [
      {
        path: "src/service.ts",
        hunks: [{ target: "return v + 1;", replacement: "return v + tax + 1;" }],
      },
    ],
    verify: echoTestsCmd,
  });
  const ctExpanded =
    /service\.test\.ts/.test(ctRes.text) && !/CHANGED_TESTS=\{changed_tests\}/.test(ctRes.text);
  if (ctExpanded || /changed_tests/i.test(applyDesc)) {
    optionalProbes.push({
      id: "edit_changed_tests",
      name: "apply_edits `{changed_tests}`",
      status: !ctRes.isError && ctExpanded ? "PASS" : "FAIL",
      metrics: { expanded: ctExpanded, ms: ctRes.ms },
      detail: ctExpanded ? "Expanded {changed_tests} -> test/service.test.ts" : "{changed_tests} was not expanded",
    });
  } else {
    optionalProbes.push({
      id: "edit_changed_tests",
      name: "apply_edits `{changed_tests}`",
      status: "SKIP",
      metrics: {},
      detail: "Not active in current build",
    });
  }

  return {
    gate: {
      id: "edit_reliability_safety",
      name: "4. Edit Reliability & Safety",
      pass,
      metrics: {
        wsRecovered,
        syntaxWarned,
        actionRequired,
        ckptCount,
        ms: round1(recoverRes.ms + syntaxRes.ms + beRes.ms),
      },
      summaryMetric: `auto-ws/indent=${wsRecovered}, syntaxWarn=${syntaxWarned}, [ACTION REQUIRED]=${actionRequired}, ckpts=${ckptCount}`,
      notes: pass ? "Recovery, sentinel, partial guard & checkpoints OK" : `Failed: ${failures.join(", ")}`,
    },
    optionalProbes,
  };
}

// ---------------------------------------------------------------------------
// Gate 5: Failure Signal Retention (`run_checks`) + Optional Hydration Probe
// ---------------------------------------------------------------------------

async function runGate5FailureSignal(client, benchRoot) {
  const dir = path.join(benchRoot, "g5-checks");
  await fs.mkdir(path.join(dir, "src"), { recursive: true });

  // Real source file on disk so inline error hydration (`hydrateErrorContext`) can read line 7
  const failFileLines = [
    `export interface ChargeInput {`,
    `  amount: number;`,
    `  currency: string;`,
    `}`,
    `export function processCharge(input: ChargeInput): number {`,
    `  const fee = input.amount * 0.02;`,
    `  const HYDRATION_SOURCE_LINE_7: number = "bad_type_sentinel";`,
    `  return fee + HYDRATION_SOURCE_LINE_7;`,
    `}`,
    "",
  ];
  await fs.writeFile(path.join(dir, "src", "demo-fail.ts"), failFileLines.join("\n"), "utf8");

  const nodeBin = JSON.stringify(process.execPath);
  const zeroTestsScript = `console.log("collected 0 items\\nno tests ran in 0.01s");`;
  const hiddenWarnScript = [
    `console.log("src/a.ts:12:5 warning TS6133: 'unusedA' is declared but its value is never read.");`,
    `console.log("src/b.ts:24:3 warning TS6133: 'unusedB' is declared but its value is never read.");`,
    `console.log("src/c.ts:30:1 warning: deprecated API usage");`,
    `console.log("Built in 0.14s");`,
  ].join(" ");
  const dedupScript = [
    `console.log("src/root1.ts(5,1): error TS2304: Cannot find name 'PRIMARY_ROOT_ALPHA'");`,
    `for (let i = 0; i < 25; i++) console.log("src/f" + i + ".ts(" + (i + 1) + ",3): error TS2322: Type 'string' is not assignable to type 'number'.");`,
    `console.log("src/root2.ts(42,7): error TS2339: Property 'SECOND_ROOT_BETA' does not exist on type 'Config'.");`,
    `console.log("Found 27 errors.");`,
    `process.exit(2);`,
  ].join(" ");
  const hydrateScript = `console.error("src/demo-fail.ts(7,9): error TS2322: Type 'string' is not assignable to type 'number'."); process.exit(1);`;

  const [radarRes, dedupRes, hydrateRes] = await Promise.all([
    client.callTool("run_checks", {
      cwd: dir,
      commands: [
        { name: "zero-tests", command: `${nodeBin} -e ${JSON.stringify(zeroTestsScript)}` },
        { name: "exit0-warns", command: `${nodeBin} -e ${JSON.stringify(hiddenWarnScript)}` },
      ],
    }),
    client.callTool("run_checks", {
      cwd: dir,
      maxChars: 1200,
      commands: [{ name: "tsc-flood", command: `${nodeBin} -e ${JSON.stringify(dedupScript)}` }],
    }),
    client.callTool("run_checks", {
      cwd: dir,
      commands: [{ name: "hydrate-probe", command: `${nodeBin} -e ${JSON.stringify(hydrateScript)}` }],
    }),
  ]);

  const hasZeroTestsWarn = /WARNING:\s*0 tests ran!/i.test(radarRes.text);
  const hasHiddenWarns = /3 warnings \(e\.g\./i.test(radarRes.text);
  const keptPrimary = /PRIMARY_ROOT_ALPHA/.test(dedupRes.text);
  const keptSecond = /SECOND_ROOT_BETA/.test(dedupRes.text);
  const dedupCollapsed = /\+\d+\s+similar:/i.test(dedupRes.text);

  const checks = {
    radarOk: !radarRes.isError && radarRes.bytes <= MAX_INLINE_BYTES,
    zeroTestsRadar: hasZeroTestsWarn,
    exit0HiddenWarnings: hasHiddenWarns,
    dedupPreservedPrimary: keptPrimary,
    dedupPreservedSecondCause: keptSecond,
    dedupCollapsedFlood: dedupCollapsed,
    dedupWithinBudget: dedupRes.bytes <= MAX_INLINE_BYTES && !hasLoneSurrogate(dedupRes.text),
  };
  const pass = Object.values(checks).every(Boolean);
  const failures = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);

  // Optional probe: inline error hydration (`HYDRATION_SOURCE_LINE_7` only exists on disk, never in stderr!)
  const hydrated = /HYDRATION_SOURCE_LINE_7/.test(hydrateRes.text);
  const optionalProbes = [
    {
      id: "checks_inline_hydration",
      name: "run_checks inline error hydration",
      status: hydrated ? "PASS" : "SKIP",
      metrics: { hydrated, bytes: hydrateRes.bytes, ms: hydrateRes.ms },
      detail: hydrated
        ? "Inlined disk source context around src/demo-fail.ts:7"
        : "Not active in current build",
    },
  ];

  return {
    gate: {
      id: "failure_signal_retention",
      name: "5. Failure Signal Retention",
      pass,
      metrics: {
        hasZeroTestsWarn,
        hasHiddenWarns,
        keptPrimary,
        keptSecond,
        dedupCollapsed,
        dedupBytes: dedupRes.bytes,
        ms: round1(radarRes.ms + dedupRes.ms),
      },
      summaryMetric: `0-test-warn=${hasZeroTestsWarn}, exit0-warns=${hasHiddenWarns}, 2nd-cause=${keptSecond}, dedup=${dedupCollapsed} (${dedupRes.bytes}B)`,
      notes: pass ? "Exit-0 radar + flood dedup preserve root causes" : `Failed: ${failures.join(", ")}`,
    },
    optionalProbes,
  };
}

// ---------------------------------------------------------------------------
// Gate 6: SessionStart Anchor (`session-start.mjs`)
// ---------------------------------------------------------------------------

async function runGate6SessionStartAnchor(benchRoot) {
  const dir = path.join(benchRoot, "g6-session");
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8"),
    fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "bench-pnpm-esm",
        type: "module",
        scripts: {
          build: "tsc",
          typecheck: "tsc --noEmit",
          test: "vitest run",
          lint: "eslint .",
        },
        devDependencies: {
          vitest: "^3.0.0",
        },
      }),
      "utf8",
    ),
    fs.writeFile(path.join(dir, "src", "index.ts"), "export const ready = true;\n", "utf8"),
  ]);

  const snap = await runSessionStartHook(SESSION_START_PATH, {
    cwd: dir,
    workspacePaths: [dir],
    hookEventName: "SessionStart",
  });

  const msg = snap.message ?? "";
  const envLine = msg.split("\n").find((l) => l.startsWith("Env:")) ?? "";
  const hasEnvAnchor =
    envLine.length > 0 &&
    envLine.length <= 96 &&
    /\bpnpm\b/.test(envLine) &&
    /\bESM\b/.test(envLine) &&
    /\btest:\s*vitest\b/.test(envLine);

  const checks = {
    exitZero: snap.code === 0 && snap.stderr === "",
    validMessage: typeof snap.message === "string" && msg.length > 0,
    hasEnvAnchor,
    under1500B: snap.bytes > 0 && snap.bytes <= MAX_SNAPSHOT_BYTES && !hasLoneSurrogate(msg),
    under200ms: snap.ms < MAX_SESSION_START_MS,
  };
  const pass = Object.values(checks).every(Boolean);
  const failures = [];
  if (!checks.exitZero) failures.push(`exit=${snap.code} stderr=${snap.stderr.trim()}`);
  if (!checks.validMessage) failures.push("missing systemMessage");
  if (!checks.hasEnvAnchor) failures.push(`missing/invalid Env anchor (${envLine || "none"})`);
  if (!checks.under1500B) failures.push(`size=${snap.bytes}B > ${MAX_SNAPSHOT_BYTES}B`);
  if (!checks.under200ms) failures.push(`latency=${snap.ms}ms >= ${MAX_SESSION_START_MS}ms`);

  return {
    id: "session_start_anchor",
    name: "6. SessionStart Env Anchor",
    pass,
    metrics: {
      envLine: envLine || null,
      envLineChars: envLine.length,
      bytes: snap.bytes,
      ms: snap.ms,
    },
    summaryMetric: `${envLine ? `"${envLine}" (${envLine.length}ch)` : "no Env:"}, ${snap.bytes}B/1500B, ${snap.ms}ms/<200ms`,
    notes: pass ? "Env anchor + byte/latency gates green" : failures.join("; "),
  };
}

// ---------------------------------------------------------------------------
// Main Runner & Reporter
// ---------------------------------------------------------------------------

function formatMarkdownReport(report) {
  const lines = [
    `# agy-fast Quality & Signal-Density Micro-Benchmark`,
    ``,
    `- Overall: **${report.ok ? "PASS" : "FAIL"}** (${report.summary.passed}/${report.summary.total} core gates passed in ${report.totalMs}ms)`,
    `- Artifacts: \`${path.relative(REPO_ROOT, MCP_SERVER_PATH)}\`, \`${path.relative(REPO_ROOT, SESSION_START_PATH)}\``,
    ``,
    `## Core Quality Gates`,
    ``,
    `| Gate | Status | Key Metrics | Notes |`,
    `| :--- | :---: | :--- | :--- |`,
  ];
  for (const g of report.gates) {
    lines.push(
      `| ${escapeMd(g.name)} | **${g.pass ? "PASS" : "FAIL"}** | ${escapeMd(g.summaryMetric)} | ${escapeMd(g.notes)} |`,
    );
  }
  lines.push(``, `## Optional / Emerging Capability Probes`, ``);
  lines.push(`| Probe | Status | Details |`);
  lines.push(`| :--- | :---: | :--- |`);
  for (const p of report.optionalProbes) {
    lines.push(`| ${escapeMd(p.name)} | ${p.status} | ${escapeMd(p.detail)} |`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const startAll = performance.now();
  const benchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-quality-bench-"));
  const ckptCacheDir = path.join(benchRoot, "ckpt-cache");
  await fs.mkdir(ckptCacheDir, { recursive: true });

  const client = new McpBenchClient(MCP_SERVER_PATH, {
    AGY_FAST_CACHE_DIR: ckptCacheDir,
  });

  try {
    await client.start();
    const tools = await client.listTools();
    const toolsByName = new Map(tools.map((t) => [t.name, t]));

    const gate1 = await runGate1BudgetAndSchema(tools);
    const { gate: gate2, optionalProbes: probes2 } = await runGate2SearchRecall(
      client,
      toolsByName,
      benchRoot,
    );
    const { gate: gate3, optionalProbes: probes3 } = await runGate3OutlineCompression(
      client,
      toolsByName,
      benchRoot,
    );
    const { gate: gate4, optionalProbes: probes4 } = await runGate4EditReliability(
      client,
      toolsByName,
      benchRoot,
      ckptCacheDir,
    );
    const { gate: gate5, optionalProbes: probes5 } = await runGate5FailureSignal(client, benchRoot);
    const gate6 = await runGate6SessionStartAnchor(benchRoot);

    const gates = [gate1, gate2, gate3, gate4, gate5, gate6];
    const optionalProbes = [...probes2, ...probes3, ...probes4, ...probes5];
    const passed = gates.filter((g) => g.pass).length;
    const totalMs = round1(performance.now() - startAll);
    const ok = passed === gates.length;

    const report = {
      ok,
      totalMs,
      summary: { passed, failed: gates.length - passed, total: gates.length },
      gates,
      optionalProbes,
    };

    if (JSON_MODE) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatMarkdownReport(report));
    }
    process.exitCode = ok ? 0 : 1;
  } finally {
    await client.close();
    await fs.rm(benchRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  process.stderr.write(`quality-benchmark fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
