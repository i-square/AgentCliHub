// 传输层：只负责进程、SSH、标准流、超时和取消，不解释目标 shell 或业务脚本。
import { spawn } from "node:child_process";
import { createOutputDecoder, decodeOutput } from "./outputEncoding.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{onData?: (chunk: string) => void, timeoutMs?: number, input?: string | Buffer | import('node:stream').Readable, signal?: AbortSignal, encoding?: string | null}} opts
 *   input：流式传输时由 pipe 处理背压；未提供输入时也关闭 stdin，避免交互命令挂起。
 *   encoding：目标机输出编码兜底（如 windows 的 "gbk"）；未提供时按严格 UTF-8 解码。
 * @returns {Promise<{code: number, output: string, stdout: string, stderr: string}>}
 */
export function runProcess(cmd, args, { onData, timeoutMs = DEFAULT_TIMEOUT_MS, input, signal, encoding } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      input?.destroy?.();
      resolve({ code: -1, output: "[cancelled]\n", stdout: "", stderr: "[cancelled]\n" });
      return;
    }
    const child = spawn(cmd, args, { windowsHide: true });
    // 原始字节是唯一事实来源：流式解码只服务实时日志，最终结果统一从字节重新解码，
    // 这样即使流式阶段判断错了编码，调用方解析到的 stdout/stderr 仍然正确。
    const chunks = [];
    const decoders = { stdout: createOutputDecoder(encoding), stderr: createOutputDecoder(encoding) };
    const reported = { stdout: false, stderr: false };
    let failed = false;

    const record = (chunk, stream) => {
      chunks.push({ stream, chunk });
      const decoder = decoders[stream];
      const text = decoder.write(chunk);
      if (text) onData?.(text);
      if (decoder.switched && !reported[stream]) {
        reported[stream] = true;
        onData?.(`\n[encoding] 检测到非 UTF-8 输出，已改用 ${decoder.effectiveEncoding} 解码后续内容\n`);
      }
    };
    const message = (text, stream = "stderr") => {
      const chunk = Buffer.from(text, "utf8");
      chunks.push({ stream, chunk });
      onData?.(text);
    };
    const stop = (text) => {
      failed = true;
      message(text, "stderr");
      input?.destroy?.();
      child.kill("SIGKILL");
    };
    const abort = () => stop("\n[cancelled] 命令已取消\n");
    const timer = setTimeout(() => stop(`\n[timeout] 命令超过 ${Math.round(timeoutMs / 1000)}s，已终止\n`), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => record(chunk, "stdout"));
    child.stderr.on("data", (chunk) => record(chunk, "stderr"));
    child.on("error", (err) => {
      failed = true;
      message(`\n[spawn error] ${err.message}\n`, "stderr");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      input?.destroy?.();
      // 同流所有字节合并后一次性解码，跨 chunk 的多字节字符不会被拆开。
      const of = (stream) => decodeOutput(Buffer.concat(chunks.filter((c) => c.stream === stream).map((c) => c.chunk)), encoding);
      resolve({ code: failed ? -1 : code ?? -1, output: orderedOutput(), stdout: of("stdout"), stderr: of("stderr") });
    });
    child.stdin.on("error", (err) => {
      if (err.code !== "EPIPE") stop(`\n[stdin error] ${err.message}\n`);
    });
    if (input?.pipe) {
      input.once("error", (err) => stop(`\n[input error] ${err.message}\n`));
      input.pipe(child.stdin);
    } else {
      child.stdin.end(input);
    }

    /** 保持 stdout/stderr 交错顺序；连续同流片段合并后再解码，避免拆开多字节字符。 */
    function orderedOutput() {
      const groups = [];
      for (const { stream, chunk } of chunks) {
        const last = groups.at(-1);
        if (last && last.stream === stream) last.parts.push(chunk);
        else groups.push({ stream, parts: [chunk] });
      }
      return groups.map((g) => decodeOutput(Buffer.concat(g.parts), encoding)).join("");
    }
  });
}

/** 远程执行原生命令（stdin 可携带 payload，如 base64 编码的文件内容） */
export function runSsh(alias, cmd, opts = {}) {
  return runProcess(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30", "--", alias, cmd],
    opts
  );
}
