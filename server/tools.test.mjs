// 合并逻辑回归测试：确保合并时不丢失 settings 中的其他字段，且 catalog 内外条目按预期处理
import assert from "node:assert";
import {
  mergeModelPicker,
  parseSettingsText,
  deriveCcAutoCompactWindow,
  mergeAutoCompactWindows,
  normalizeAutoCompactWindows
} from "./tools.mjs";

// ── mergeModelPicker ─────────────────────────────────────────────────────────
const catalogSlugs = new Set(["glm-5.3", "k3", "kimi-for-coding", "deepseek-v4-pro"]);

console.log("测试 1：空 settings 写入新 options");
{
  const r = mergeModelPicker({}, [{ model: "k3[1m]", label: "Kimi K3" }], catalogSlugs);
  assert.deepStrictEqual(r.settings.modelPicker.options, [{ model: "k3[1m]", label: "Kimi K3" }]);
  assert.strictEqual(r.kept, 0, "无手工条目");
  assert.ok(!("env" in r.settings), "不引入其他字段");
}

console.log("测试 2：保留 settings 其他字段");
{
  const cur = { env: { A: "1" }, outputStyle: "pro", modelPicker: { options: [] } };
  const r = mergeModelPicker(cur, [{ model: "k3[1m]", label: "K3" }], catalogSlugs);
  assert.strictEqual(r.settings.env.A, "1");
  assert.strictEqual(r.settings.outputStyle, "pro");
  assert.strictEqual(r.kept, 0);
}

console.log("测试 3：手工条目（catalog 外）保留且排在后面");
{
  const cur = {
    modelPicker: {
      options: [
        { model: "glm-5.3[1m]", label: "旧 GLM" },
        { model: "my-custom", label: "手工" },
        { model: "k3[1m]", label: "旧 K3" }
      ]
    }
  };
  const newOpts = [{ model: "deepseek-v4-pro[1m]", label: "DeepSeek" }];
  const r = mergeModelPicker(cur, newOpts, catalogSlugs);
  assert.deepStrictEqual(
    r.settings.modelPicker.options.map((o) => o.model),
    ["deepseek-v4-pro[1m]", "my-custom"]
  );
  assert.strictEqual(r.kept, 1, "my-custom 是手工条目");
}

console.log("测试 4：多个手工条目按原顺序保留");
{
  const cur = {
    modelPicker: {
      options: [
        { model: "glm-5.3[1m]", label: "旧" },
        { model: "extra-1", label: "手工1" },
        { model: "k3[1m]", label: "旧2" },
        { model: "extra-2", label: "手工2" }
      ]
    }
  };
  const r = mergeModelPicker(cur, [{ model: "kimi-for-coding[1m]", label: "Kimi" }], catalogSlugs);
  assert.deepStrictEqual(
    r.settings.modelPicker.options.map((o) => o.model),
    ["kimi-for-coding[1m]", "extra-1", "extra-2"]
  );
  assert.strictEqual(r.kept, 2);
}

console.log("测试 5：去掉 [1m] 后缀再匹配 catalog slug");
{
  const cur = { modelPicker: { options: [{ model: "k3[1m]", label: "旧" }, { model: "orphan", label: "孤儿" }] } };
  const r = mergeModelPicker(cur, [{ model: "k3", label: "新K3不带后缀" }], catalogSlugs);
  assert.deepStrictEqual(
    r.settings.modelPicker.options.map((o) => o.model),
    ["k3", "orphan"]
  );
  assert.strictEqual(r.kept, 1);
}

// ── parseSettingsText ────────────────────────────────────────────────────────
console.log("测试 6：空文本 → {}");
assert.deepStrictEqual(parseSettingsText("", "test"), {});
assert.deepStrictEqual(parseSettingsText("  \n ", "test"), {});

console.log("测试 7：非法 JSON 抛错");
assert.throws(() => parseSettingsText("{broken", "test.json"), /不是合法的 JSON 对象/);
assert.throws(() => parseSettingsText("[]", "test.json"), /不是合法的 JSON 对象/);
assert.throws(() => parseSettingsText("null", "test.json"), /不是合法的 JSON 对象/);

console.log("测试 8：合法 JSON 对象通过");
assert.deepStrictEqual(parseSettingsText('{"a":1}', "test"), { a: 1 });

// ── deriveCcAutoCompactWindow ───────────────────────────────────────────────
console.log("测试 9：glm-5.4 50% 硬上限 → CC 窗口精确对齐");
{
  const r = deriveCcAutoCompactWindow({
    context_window: 1048576,
    max_context_window: 1048576,
    effective_context_window_percent: 50,
    auto_compact_token_limit: null
  });
  assert.deepStrictEqual(r, {
    codexTrigger: 524288,
    ccContext: 1000000,
    suggestedWindow: 557288,
    exact: true
  });
}

console.log("测试 10：95% + 默认 90% → 943718");
{
  const r = deriveCcAutoCompactWindow({
    context_window: 1048576,
    effective_context_window_percent: 95,
    auto_compact_token_limit: null
  });
  assert.strictEqual(r.codexTrigger, 943718);
  assert.strictEqual(r.suggestedWindow, 976718);
  assert.strictEqual(r.exact, true);
}

console.log("测试 11：显式 auto_compact_token_limit 低于 90% 时优先");
{
  const r = deriveCcAutoCompactWindow({
    context_window: 1048576,
    effective_context_window_percent: 95,
    auto_compact_token_limit: 500000
  });
  assert.strictEqual(r.codexTrigger, 500000);
  assert.strictEqual(r.suggestedWindow, 533000);
}

console.log("测试 12：显式上限高于 90% 时被 clamp");
{
  const r = deriveCcAutoCompactWindow({
    context_window: 1048576,
    effective_context_window_percent: 95,
    auto_compact_token_limit: 990000
  });
  assert.strictEqual(r.codexTrigger, 943718);
}

console.log("测试 13：小上下文模型被 CC 200K 假设截断");
{
  const r = deriveCcAutoCompactWindow({
    context_window: 204800,
    effective_context_window_percent: 95,
    auto_compact_token_limit: null
  });
  assert.deepStrictEqual(r, {
    codexTrigger: 184320,
    ccContext: 200000,
    suggestedWindow: 200000,
    exact: false
  });
}

console.log("测试 14：缺 context 返回 null");
assert.strictEqual(deriveCcAutoCompactWindow({ slug: "x" }), null);

// ── mergeAutoCompactWindows ─────────────────────────────────────────────────
console.log("测试 15：写入并保留其它 modelSettings 字段");
{
  const cur = {
    modelSettings: {
      "claude-opus-5-5": { effortLevel: "medium" },
      "glm-5.4": { autoCompactWindow: 900000 }
    }
  };
  const r = mergeAutoCompactWindows(cur, { "glm-5.4": 512000, "deepseek-flash": 900000 });
  assert.strictEqual(r.modelSettings["glm-5.4"].autoCompactWindow, 512000);
  assert.strictEqual(r.modelSettings["deepseek-flash"].autoCompactWindow, 900000);
  assert.strictEqual(r.modelSettings["claude-opus-5-5"].effortLevel, "medium");
}

console.log("测试 16：null 只移除 autoCompactWindow，保留 effortLevel");
{
  const r = mergeAutoCompactWindows(
    { modelSettings: { "glm-5.4": { autoCompactWindow: 900000, effortLevel: "high" } } },
    { "glm-5.4": null }
  );
  assert.deepStrictEqual(r.modelSettings["glm-5.4"], { effortLevel: "high" });
}

console.log("测试 17：清空后删除空对象和 modelSettings");
{
  const r = mergeAutoCompactWindows(
    { modelSettings: { "glm-5.4": { autoCompactWindow: 900000 } } },
    { "glm-5.4": null }
  );
  assert.ok(!("modelSettings" in r));
}

console.log("测试 18：updates=undefined 完全不动");
{
  const cur = { modelSettings: { "glm-5.4": { autoCompactWindow: 900000 } } };
  assert.strictEqual(mergeAutoCompactWindows(cur, undefined), cur);
}

console.log("测试 19：未提交的模型保持原样");
{
  const r = mergeAutoCompactWindows(
    { modelSettings: { k3: { autoCompactWindow: 900000 } } },
    { "glm-5.4": 512000 }
  );
  assert.strictEqual(r.modelSettings.k3.autoCompactWindow, 900000);
}

// ── normalizeAutoCompactWindows ─────────────────────────────────────────────
const allowed = new Map([["glm-5.4", 1000000], ["glm-5-turbo", 200000]]);
console.log("测试 20：合法值与 null/auto");
{
  assert.deepStrictEqual(
    normalizeAutoCompactWindows({ "glm-5.4": 512000, "glm-5-turbo": "auto" }, allowed),
    { "glm-5.4": 512000, "glm-5-turbo": null }
  );
  assert.strictEqual(normalizeAutoCompactWindows(undefined, allowed), null);
}

console.log("测试 21：未知模型/越界/超上下文报错");
{
  assert.throws(() => normalizeAutoCompactWindows({ unknown: 500000 }, allowed), /未知模型/);
  assert.throws(() => normalizeAutoCompactWindows({ "glm-5.4": 99999 }, allowed), /100000–1000000/);
  assert.throws(() => normalizeAutoCompactWindows({ "glm-5.4": 1000001 }, allowed), /100000–1000000/);
  assert.throws(() => normalizeAutoCompactWindows({ "glm-5-turbo": 300000 }, allowed), /上下文/);
}

// 文件读写的错误、权限与协议回归现由 hostFiles.test.mjs 覆盖。
