// 领域逻辑：Codex CLI / Claude Code 的状态检查、npm 更新（含 rename 失败清理重试）、app-server 停止、模型目录推送
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectHostShell, runHostPwsh, runHostBash } from "./hostShell.mjs";
import { requireCapability } from "./capabilities.mjs";
import { bashQuote as sq, pwshQuote as psq, bashPathExpr, windowsPathExpr, readText, writeTextAtomic, removeFile } from "./hostFiles.mjs";
import { detectLocalPlatform } from "./platform.mjs";

export const TOOLS = {
  codex: { label: "Codex CLI", bin: "codex", npmPkg: "@openai/codex" },
  claude: { label: "Claude Code", bin: "claude", npmPkg: "@anthropic-ai/claude-code" }
};

export const DEFAULT_CATALOG_TARGET = "~/.codex/models.json";

// nvm 管理的 node 优先：用户的 CLI 通常装在 nvm 版本目录而非系统 node 下。
// 逐目录 prepend，glob 升序展开后最高版本最终位于 PATH 最前；无 ~/.nvm 时为无操作。
const AUTO_PRELUDE = [
  "for d in \"$HOME\"/.nvm/versions/node/*/bin; do",
  "  [ -x \"$d/npm\" ] && PATH=\"$d:$PATH\"",
  "done",
  "export PATH"
].join("\n");

/** 主机 prelude（用户自定义，如代理/nvm 初始化）+ 自动 nvm PATH；所有远程脚本都应以它开头 */
export function bashPrelude(host) {
  const parts = [];
  if (host.prelude?.trim()) parts.push(host.prelude.trim());
  parts.push(AUTO_PRELUDE);
  return parts.join("\n");
}

/** 路径等价比较：展开 ~、统一分隔符；本机 Windows 不区分大小写 */
function normalizeCatalogPath(p, home, caseInsensitive) {
  let s = (p ?? "").trim();
  if (!s) return "";
  if (s === "~") s = home;
  else if (s.startsWith("~/") || s.startsWith("~\\")) s = home.replace(/[\\/]+$/, "") + "/" + s.slice(2);
  s = s.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * catalog 推送就绪判定（仅提示与门控，不修改目标机 config.toml）：
 * config.toml 开启了 model_catalog_json 且路径与 hub 设置的目标路径一致，才允许推送。
 */
export function catalogReadiness(host, st, targetPath) {
  if (!st?.checkedAt || st.catalogJson === undefined) {
    return { ready: false, reason: "尚未采集该主机的 catalog 配置，请先执行一次「检查」" };
  }
  const configured = (st.catalogJson ?? "").trim();
  if (!configured) {
    return { ready: false, reason: "该主机 config.toml 未开启 model_catalog_json，codex 不会加载本地 catalog 文件" };
  }
  const home = host.kind === "local" ? os.homedir() : st.home ?? "~";
  const caseInsensitive = host.kind === "local"
    ? detectLocalPlatform().sysname === "windows"
    : st.probe?.meta?.shell === "pwsh" || /^Windows/i.test(st.probe?.meta?.uname ?? "");
  if (normalizeCatalogPath(configured, home, caseInsensitive) !== normalizeCatalogPath(targetPath, home, caseInsensitive)) {
    return { ready: false, reason: `config.toml 中的路径「${configured}」与目标路径「${targetPath}」不一致` };
  }
  return { ready: true, reason: "" };
}

/** 从 `codex-cli 0.156.1` / `2.1.280 (Claude Code)` 这类输出中提取 semver */
function extractSemver(text) {
  const m = /\d+\.\d+\.\d+/.exec(text ?? "");
  return m ? m[0] : "";
}

function parseStatusBlock(output) {
  const m = /__STATUS_BEGIN__([\s\S]*?)__STATUS_END__/.exec(output);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+)=(.*)$/.exec(line.trim());
    if (kv) fields[kv[1]] = kv[2];
  }
  return {
    npmRoot: fields.npmRoot ?? "",
    node: fields.node ?? "",
    codex: extractSemver(fields.codex),
    claude: extractSemver(fields.claude),
    latestCodex: extractSemver(fields.latestCodex),
    latestClaude: extractSemver(fields.latestClaude),
    home: fields.home ?? "",
    catalogJson: fields.catalogJson ?? "",
    catalogHash: fields.catalogHash ?? ""
  };
}

function bashStatusScript(host, catalogTarget) {
  return `${bashPrelude(host)}
echo "__STATUS_BEGIN__"
echo "npmRoot=$(npm root -g 2>/dev/null)"
echo "node=$(node -v 2>/dev/null)"
echo "codex=$(codex --version 2>/dev/null | head -n 1)"
echo "claude=$(claude --version 2>/dev/null | head -n 1)"
echo "latestCodex=$(npm view ${TOOLS.codex.npmPkg} version 2>/dev/null | tail -n 1)"
echo "latestClaude=$(npm view ${TOOLS.claude.npmPkg} version 2>/dev/null | tail -n 1)"
echo "home=$HOME"
cfg="$HOME/.codex/config.toml"
mcj=$(grep -E "^[[:space:]]*model_catalog_json[[:space:]]*=" "$cfg" 2>/dev/null | head -n 1 | sed -E "s/^[^\\"]*\\"([^\\"]*)\\".*$/\\1/")
echo "catalogJson=$mcj"
t=${bashPathExpr(catalogTarget)}
if [ -f "$t" ]; then
  h=$(sha256sum "$t" 2>/dev/null | cut -c1-12)
  [ -z "$h" ] && h=$(shasum -a 256 "$t" 2>/dev/null | cut -c1-12)
  [ -z "$h" ] && h=$(openssl dgst -sha256 "$t" 2>/dev/null | sed -E "s/.*= //" | cut -c1-12)
  echo "catalogHash=$h"
else
  echo "catalogHash="
fi
echo "__STATUS_END__"`;
}

function windowsStatusScript(catalogTarget) {
  return `
$ErrorActionPreference = 'Continue'
function Get-CmdVersion($name) {
  if (Get-Command $name -ErrorAction SilentlyContinue) {
    try { return (& $name --version 2>$null | Select-Object -First 1) } catch { return '' }
  }
  return ''
}
function Get-NpmView($pkg) {
  try { return (npm view $pkg version 2>$null | Select-Object -Last 1) } catch { return '' }
}
function Get-CatalogHash($p) {
  if (Test-Path $p) { try { return (Get-FileHash -Algorithm SHA256 $p).Hash.Substring(0,12).ToLower() } catch { return '' } }
  return ''
}
Write-Output '__STATUS_BEGIN__'
Write-Output ('npmRoot=' + ((npm root -g 2>$null) | Select-Object -Last 1))
Write-Output ('node=' + (node -v 2>$null))
Write-Output ('codex=' + (Get-CmdVersion codex))
Write-Output ('claude=' + (Get-CmdVersion claude))
Write-Output ('latestCodex=' + (Get-NpmView '${TOOLS.codex.npmPkg}'))
Write-Output ('latestClaude=' + (Get-NpmView '${TOOLS.claude.npmPkg}'))
Write-Output ('home=' + $HOME)
$mcj = ''
$cfg = Join-Path $HOME '.codex\\config.toml'
if (Test-Path $cfg) {
  $hit = Select-String -Path $cfg -Pattern '^\\s*model_catalog_json\\s*=\\s*"([^"]*)"' | Select-Object -First 1
  if ($hit) { $mcj = $hit.Matches[0].Groups[1].Value }
}
Write-Output ('catalogJson=' + $mcj)
Write-Output ('catalogHash=' + (Get-CatalogHash ${windowsPathExpr(catalogTarget)}))
Write-Output '__STATUS_END__'
`;
}

export async function checkHost(host, onData, catalogTarget = DEFAULT_CATALOG_TARGET) {
  const shell = await requireCapability(host, "check");
  const result = shell.family === "windows"
    ? await runHostPwsh(host, windowsStatusScript(catalogTarget), { onData, timeoutMs: 120_000 })
    : await runHostBash(host, bashStatusScript(host, catalogTarget), { onData, timeoutMs: 120_000 });
  if (result.code !== 0) throw new Error(`状态检查失败（exit=${result.code}），请检查主机连通性`);
  const status = parseStatusBlock(result.stdout);
  if (!status) throw new Error("未能解析状态输出，请检查主机连通性与 prelude 配置");
  return status;
}

const baseSlug = (model) => String(model).replace(/\[[^\]]*\]$/, "");

// Claude Code 侧的实际触发点 = autoCompactWindow - 输出预留 - 13K buffer。
// 三方模型默认 maxOutputTokens=32000，但输出预留最多只扣 20000，所以总预留是 33000。
export const CC_OUTPUT_RESERVE = 20_000;
export const CC_COMPACT_BUFFER = 13_000;
export const CC_COMPACT_RESERVE = CC_OUTPUT_RESERVE + CC_COMPACT_BUFFER;
export const CC_AUTO_COMPACT_MIN = 100_000;
export const CC_AUTO_COMPACT_MAX = 1_000_000;
// Claude Code 对未识别模型的默认上下文；带 [1m] 的模型按 1M 处理。
export const CC_UNKNOWN_MODEL_CONTEXT = 200_000;

/**
 * 从 Codex catalog 条目推导 Claude Code 的 autoCompactWindow。
 * Codex 实际触发点 = min(90% 或显式上限, effective_context_window_percent 硬上限)；
 * Claude Code 在该窗口上还会再减 33000，所以反推窗口时要补回这部分。
 */
export function deriveCcAutoCompactWindow(model) {
  const ctx = Number(model?.context_window ?? model?.max_context_window ?? 0);
  if (!Number.isFinite(ctx) || ctx <= 0) return null;

  const effRaw = Number(model?.effective_context_window_percent);
  const eff = Number.isFinite(effRaw) && effRaw > 0 ? Math.min(effRaw, 100) : 95;
  const auto90 = Math.floor(ctx * 0.9);
  const explicitRaw = model?.auto_compact_token_limit;
  const explicit = explicitRaw == null ? NaN : Number(explicitRaw);
  const auto = Number.isFinite(explicit) && explicit >= 0 ? Math.min(explicit, auto90) : auto90;
  const codexTrigger = Math.min(auto, Math.floor((ctx * eff) / 100));

  // 模型名是否带 [1m] 由 buildModelPickerList 决定；这里对齐同一口径。
  const ccContext = ctx >= CC_AUTO_COMPACT_MAX ? CC_AUTO_COMPACT_MAX : CC_UNKNOWN_MODEL_CONTEXT;
  const suggestedWindow = Math.max(
    CC_AUTO_COMPACT_MIN,
    Math.min(codexTrigger + CC_COMPACT_RESERVE, ccContext, CC_AUTO_COMPACT_MAX)
  );
  return {
    codexTrigger,
    ccContext,
    suggestedWindow,
    // 未被 CC 上下文/最小值截断，补回预留后能精确回到 Codex 触发点
    exact: suggestedWindow - CC_COMPACT_RESERVE === codexTrigger
  };
}

/**
 * 把 autoCompactWindows 合并进 settings.modelSettings：
 * - 数字：写入/更新该模型的 autoCompactWindow，保留其它字段（如 effortLevel）
 * - null：只移除 autoCompactWindow；对象空了就删掉该模型；modelSettings 空了就删掉整个字段
 * - updates 为 undefined：完全不动
 */
export function mergeAutoCompactWindows(settings, updates) {
  if (!updates) return settings;

  const rawModelSettings = settings.modelSettings;
  const modelSettings =
    rawModelSettings && typeof rawModelSettings === "object" && !Array.isArray(rawModelSettings)
      ? { ...rawModelSettings }
      : {};
  for (const [slug, value] of Object.entries(updates)) {
    const current = modelSettings[slug];
    const existing = current && typeof current === "object" && !Array.isArray(current) ? current : {};
    if (value == null) {
      const { autoCompactWindow: _omit, ...rest } = existing;
      if (Object.keys(rest).length) modelSettings[slug] = rest;
      else delete modelSettings[slug];
    } else {
      modelSettings[slug] = { ...existing, autoCompactWindow: value };
    }
  }

  const next = { ...settings };
  if (Object.keys(modelSettings).length) next.modelSettings = modelSettings;
  else delete next.modelSettings;
  return next;
}

/**
 * 校验前端提交的 autoCompactWindows：
 * key 必须是本次 options 里的模型；值为 null/"auto"（移除）或 100000–1000000 的整数；
 * 且不能超过该模型在 Claude Code 里的上下文。
 */
export function normalizeAutoCompactWindows(input, allowedContextBySlug) {
  if (input === undefined) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("autoCompactWindows 必须是对象");
  }

  const out = {};
  for (const [slug, raw] of Object.entries(input)) {
    if (!allowedContextBySlug.has(slug)) throw new Error(`未知模型：${slug}`);
    if (raw === null || raw === "auto") {
      out[slug] = null;
      continue;
    }
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(n) || n < CC_AUTO_COMPACT_MIN || n > CC_AUTO_COMPACT_MAX) {
      throw new Error(`${slug} 的自动压缩窗口必须是 ${CC_AUTO_COMPACT_MIN}–${CC_AUTO_COMPACT_MAX} 的整数`);
    }
    const ctx = allowedContextBySlug.get(slug) || 0;
    if (ctx > 0 && n > ctx) {
      throw new Error(`${slug} 在 Claude Code 中的上下文是 ${ctx}，压缩窗口不能超过它`);
    }
    out[slug] = n;
  }
  return out;
}

/**
 * 把勾选的 options 合并进 settings 对象的 modelPicker.options：
 * catalog 内的条目以 options 为准，catalog 之外的手工条目原样保留（排在后面）。
 */
export function mergeModelPicker(settings, options, catalogSlugs) {
  const extras = (settings.modelPicker?.options ?? []).filter((o) => !catalogSlugs.has(baseSlug(o?.model)));
  return {
    settings: { ...settings, modelPicker: { ...settings.modelPicker, options: [...options, ...extras] } },
    kept: extras.length
  };
}

/** 解析 settings.json 原文；空文件视为 {}，非法 JSON 直接报错（拒绝覆盖用户手写的坏文件） */
export function parseSettingsText(raw, where) {
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* 走下面的统一报错 */ }
  throw new Error(`${where} 不是合法的 JSON 对象，已中止（未做任何修改）`);
}

/** 合并目标机 Claude 配置；读取失败一律中止，已有配置写回前备份为 .bak。 */
export async function applyCcPickerToHost(host, { options, catalogSlugs, autoCompactWindows }, onData = () => {}) {
  await requireCapability(host, "claudeSettings");
  const targetPath = "~/.claude/settings.json";
  const cur = await readText(host, targetPath);
  if (cur.state === "error") throw new Error(`读取 ${targetPath} 失败，已中止：${cur.reason}`);
  const parsed = parseSettingsText(cur.content ?? "", targetPath);
  const { settings, kept } = mergeModelPicker(parsed, options, catalogSlugs);
  const merged = mergeAutoCompactWindows(settings, autoCompactWindows);
  await writeTextAtomic(host, targetPath, JSON.stringify(merged, null, 2) + "\n", { backupSuffix: ".bak", onData });
  const compactCount = autoCompactWindows ? Object.keys(autoCompactWindows).length : 0;
  onData(`${options.length} 个模型，保留 ${kept} 个手工条目${compactCount ? `，${compactCount} 个压缩窗口` : ""}\n`);
  return { count: options.length, kept, compactCount };
}

/** 推送 catalog 后清除同目录的缓存；所有路径均在目标主机解释。 */
export async function pushCatalog(host, rendered, { targetPath, onData = () => {} }) {
  const runtime = await requireCapability(host, "catalogPush");
  await writeTextAtomic(host, targetPath, rendered, { backupSuffix: "", onData });
  const targetPaths = runtime.family === "windows" ? path.win32 : path.posix;
  const cache = targetPaths.join(targetPaths.dirname(targetPath), "models_cache.json");
  await removeFile(host, cache);
  onData(`已删除 ${cache}\n`);
}

function bashUpdateScript(host, pkg) {
  return `${bashPrelude(host)}
echo "npmRoot=$(npm root -g 2>/dev/null)"
npm install -g "${pkg}@latest" 2>&1
echo "__EXIT_CODE__=$?"`;
}

function windowsUpdateScript(pkg) {
  return `
$ErrorActionPreference = 'Continue'
Write-Output ('npmRoot=' + ((npm root -g 2>$null) | Select-Object -Last 1))
npm install -g "${pkg}@latest" 2>&1 | ForEach-Object { $_.ToString() }
Write-Output ('__EXIT_CODE__=' + $LASTEXITCODE)
`;
}

function parseExitCode(output) {
  const m = /__EXIT_CODE__=(-?\d+)/.exec(output);
  return m ? Number(m[1]) : -1;
}

/** npm rename 失败时报错中的源/目标目录 */
export function parseRenamePaths(output) {
  if (!/rename/i.test(output)) return [];
  const paths = [];
  // 格式1：npm error path / dest 分行输出
  for (const re of [/npm (?:error|ERR!) path (.+)$/gim, /npm (?:error|ERR!) dest (.+)$/gim]) {
    for (const m of output.matchAll(re)) paths.push(m[1].trim());
  }
  // 格式2：单行带引号 "rename 'A' -> 'B'"（npm 11 ENOTEMPTY/EPERM 常见写法）
  for (const m of output.matchAll(/rename\s+'([^']+)'\s*->\s*'([^']+)'/gi)) {
    paths.push(m[1].trim(), m[2].trim());
  }
  // 格式3：单行无引号（仅绝对路径，避免误匹配散文文本）
  for (const m of output.matchAll(/rename\s+((?:[A-Za-z]:[\\/]|\/)[^\s'"]+)\s*->\s*((?:[A-Za-z]:[\\/]|\/)[^\s'"]+)/gi)) {
    paths.push(m[1].trim(), m[2].trim());
  }
  return [...new Set(paths)];
}

/** 只允许删除 npm 全局 node_modules 内的目录，防止误删 */
function pathsUnderNpmRoot(npmRoot, paths) {
  if (!npmRoot) return [];
  const normRoot = npmRoot.replace(/[\\/]+$/, "").toLowerCase();
  return paths.filter((p) => {
    const norm = p.replace(/[\\/]+$/, "").toLowerCase();
    return norm.startsWith(normRoot + "/") || norm.startsWith(normRoot + "\\");
  });
}

async function deletePaths(host, paths, onData) {
  if (host.kind === "local") {
    for (const p of paths) {
      onData(`[cleanup] 删除 ${p}\n`);
      await fs.promises.rm(p, { recursive: true, force: true });
    }
  } else {
    const shell = await detectHostShell(host);
    if (shell.family === "windows") {
      const script = `$ErrorActionPreference = 'Stop'\n${paths.map((p) => `Remove-Item -LiteralPath ${psq(p)} -Recurse -Force`).join("\n")}`;
      await runHostPwsh(host, script, {
        onData: (c) => onData(`[cleanup] Remove-Item ${paths.join(" , ")}${c ? `\n${c}` : "\n"}`)
      });
    } else {
      const quoted = paths.map(sq).join(" ");
      // command rm：rm 处于参数位不被 alias 展开，同时绕过同名函数（比 \rm 更强），
      // 规避主机把 rm 包装成交互式确认脚本（需输入 YES）导致删除卡死
      await runHostBash(host, `command rm -rf -- ${quoted}`, {
        onData: (c) => onData(`[cleanup] rm -rf ${paths.join(" , ")}${c ? `\n${c}` : "\n"}`)
      });
    }
  }
}

async function runNpmInstall(host, pkg, onData) {
  const shell = await requireCapability(host, "npmUpdate");
  const result = shell.family === "windows"
    ? await runHostPwsh(host, windowsUpdateScript(pkg), { onData, timeoutMs: 600_000 })
    : await runHostBash(host, bashUpdateScript(host, pkg), { onData, timeoutMs: 600_000 });
  const npmRoot = /npmRoot=(.+)/.exec(result.output)?.[1]?.trim() ?? "";
  return { code: result.code === 0 ? parseExitCode(result.stdout) : result.code, output: result.output, npmRoot };
}

export async function updateTool(host, toolId, onData) {
  const tool = TOOLS[toolId];
  if (!tool) throw new Error(`未知工具: ${toolId}`);

  let attempt = await runNpmInstall(host, tool.npmPkg, onData);
  if (attempt.code === 0) return { ok: true, retried: false };

  const candidates = pathsUnderNpmRoot(attempt.npmRoot, parseRenamePaths(attempt.output));
  if (candidates.length === 0) {
    throw new Error(
      "npm 更新失败且未匹配到可自动清理的 rename 目录；若是文件占用（如 app-server 正在运行），请先停止 app-server 再更新。详见日志。"
    );
  }

  onData(`\n[retry] 检测到 rename 失败，清理残留目录后重试一次……\n`);
  await deletePaths(host, candidates, onData);
  attempt = await runNpmInstall(host, tool.npmPkg, onData);
  if (attempt.code !== 0) {
    throw new Error("清理后重试仍失败，请查看日志手动处理");
  }
  return { ok: true, retried: true };
}

function bashRestartScript(host) {
  return `${bashPrelude(host)}
pids=$(pgrep -f "[c]odex.*app-server" || true)
if [ -n "$pids" ]; then
  echo "发现 app-server 进程: $(echo $pids | tr '\\n' ' ')"
  pkill -f "[c]odex.*app-server"
  sleep 1
  if pgrep -f "[c]odex.*app-server" >/dev/null; then
    echo "WARN: 仍有 app-server 进程存活"
    exit 1
  else
    echo "已停止。Codex desktop 重连后会自动拉起新版本。"
  fi
else
  echo "当前没有运行中的 app-server"
fi`;
}

const WINDOWS_RESTART_SCRIPT = `
$ErrorActionPreference = 'Continue'
$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -match 'app-server' -and $_.CommandLine -match 'codex'
}
if ($procs) {
  foreach ($p in $procs) {
    Write-Output ("停止进程 PID=" + $p.ProcessId + " : " + $p.Name)
    Stop-Process -Id $p.ProcessId -Force -ErrorAction Continue
  }
  Write-Output '已停止。Codex desktop 重连后会自动拉起新版本。'
} else {
  Write-Output '当前没有运行中的 app-server'
}
`;

export async function restartAppServer(host, onData) {
  const shell = await requireCapability(host, "restart");
  const result = shell.family === "windows"
    ? await runHostPwsh(host, WINDOWS_RESTART_SCRIPT, { onData, timeoutMs: 60_000 })
    : await runHostBash(host, bashRestartScript(host), { onData, timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error("app-server 停止失败，详见日志");
  return { ok: true };
}
