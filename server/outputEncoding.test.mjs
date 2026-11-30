import test from "node:test";
import assert from "node:assert/strict";
import { runProcess } from "./exec.mjs";
import { parseWindowsShellProbe } from "./hostShell.mjs";
import {
  decodeOutput,
  createOutputDecoder,
  encodingFromCodePage,
  encodingFromCulture
} from "./outputEncoding.mjs";

// “当前” 的 GBK 字节；UTF-8 下不是合法序列，可用于验证兜底解码。
const GBK_CURRENT = Buffer.from([0xb5, 0xb1, 0xc7, 0xb0]);
// “中文” 的 Big5 字节。
const BIG5_CHINESE = Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]);

test("代码页与区域映射到传统编码，UTF-8 与未知值不产生兜底", () => {
  assert.equal(encodingFromCodePage(936), "gbk");
  assert.equal(encodingFromCodePage("950"), "big5");
  assert.equal(encodingFromCodePage(932), "shift_jis");
  assert.equal(encodingFromCodePage(65001), null, "UTF-8 不需要兜底");
  assert.equal(encodingFromCodePage(4242), null, "未知代码页不猜测");
  assert.equal(encodingFromCodePage(undefined), null);
  assert.equal(encodingFromCulture("zh-CN"), "gbk");
  assert.equal(encodingFromCulture("zh-TW"), "big5");
  assert.equal(encodingFromCulture("ja-JP"), "shift_jis");
  assert.equal(encodingFromCulture("ko-KR"), "euc-kr");
  assert.equal(encodingFromCulture("en-US"), null);
});

test("解码优先严格 UTF-8，其次目标机传统编码，最后逐字节保留", () => {
  assert.equal(decodeOutput(Buffer.from("中文", "utf8")), "中文");
  assert.equal(decodeOutput(GBK_CURRENT, "gbk"), "当前");
  assert.equal(decodeOutput(BIG5_CHINESE, "big5"), "中文");
  // 缺少兜底编码时按字节保留：不丢字节，也不插入替换字符
  const preserved = decodeOutput(GBK_CURRENT);
  assert.equal(Buffer.from(preserved, "latin1").equals(GBK_CURRENT), true);
  assert.equal(decodeOutput(Buffer.alloc(0)), "");
});

test("流式解码跨 chunk 保留多字节字符，并在非法序列处切换编码", () => {
  const utf8 = createOutputDecoder("gbk");
  const bytes = Buffer.from("中文日志", "utf8");
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += utf8.write(bytes.subarray(i, i + 1));
  text += utf8.end();
  assert.equal(text, "中文日志");
  assert.equal(utf8.switched, false);

  const legacy = createOutputDecoder("gbk");
  const first = legacy.write(Buffer.from("ok ", "utf8"));
  assert.equal(first, "ok ");
  assert.equal(legacy.switched, false);
  const second = legacy.write(GBK_CURRENT);
  assert.equal(legacy.switched, true);
  assert.equal(legacy.effectiveEncoding, "gbk");
  assert.equal(first + second, "ok 当前");
  assert.equal(legacy.end(), "");
});

test("执行层按目标机编码解码最终结果，即使流式阶段已出现乱码", async () => {
  // 子进程直接写 GBK 字节，模拟绕过 [Console]::OutputEncoding 的原生工具
  const script = `process.stdout.write(Buffer.from([0xb5,0xb1,0xc7,0xb0])); process.stderr.write(Buffer.from([0xd5,0xfd,0xb3,0xa3]))`;
  const raw = await runProcess(process.execPath, ["-e", script], { encoding: null });
  assert.equal(Buffer.from(raw.stdout, "latin1").equals(GBK_CURRENT), true, "无兜底编码时按字节保留");

  const decoded = await runProcess(process.execPath, ["-e", script], { encoding: "gbk" });
  assert.equal(decoded.code, 0);
  assert.equal(decoded.stdout, "当前");
  assert.equal(decoded.stderr, "正常");
  assert.equal(decoded.output, "当前正常");
});

test("执行层合并同流片段，跨 chunk 的 UTF-8 字符不被拆开", async () => {
  const script = `const b = Buffer.from("中文","utf8"); process.stdout.write(b.subarray(0,1)); setTimeout(()=>process.stdout.write(b.subarray(1)),10)`;
  const result = await runProcess(process.execPath, ["-e", script]);
  assert.equal(result.stdout, "中文");
});

test("Windows shell 探测携带输出编码，缺失时不影响原有识别", () => {
  assert.deepEqual(parseWindowsShellProbe("__ACH_WINDOWS_POWERSHELL__\nCore\n"), {
    family: "windows", executable: "pwsh", source: "detected"
  });
  assert.deepEqual(
    parseWindowsShellProbe("__ACH_WINDOWS_POWERSHELL__\nDesktop\n__ACH_WINDOWS_OUTPUT_ENCODING__=936|zh-CN\n"),
    { family: "windows", executable: "powershell", source: "detected", outputEncoding: "gbk" }
  );
  assert.deepEqual(
    parseWindowsShellProbe("__ACH_WINDOWS_POWERSHELL__\nCore\n__ACH_WINDOWS_OUTPUT_ENCODING__=65001|zh-CN\n"),
    { family: "windows", executable: "pwsh", source: "detected" },
    "UTF-8 控制台不设置兜底编码"
  );
});
