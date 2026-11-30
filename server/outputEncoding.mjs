// 目标机命令输出的编码处理。
//
// 下发脚本和接收输出是两条独立的编码链路：
//   1. 下发：Windows 走 -EncodedCommand（UTF-16LE），Bash 走 base64 + UTF-8，中文不会在传输中损坏；
//   2. 接收：取决于目标机上“实际写 stdout 的进程”的编码，与下发方式无关。
//
// 各环境的输出编码来源：
//   Windows PowerShell  受控制台代码页控制（中文系统为 CP936/GBK）。hostShell 会在脚本开头
//                       强制切到 UTF-8；切换失效、旧版 PowerShell 或子进程绕过时靠本模块兜底。
//   Windows cmd 子进程  继承父进程控制台代码页，同上。
//   Linux / macOS Bash  由 locale 决定，通常为 UTF-8；非 UTF-8 时按字节保留兜底。
//
// 兜底顺序：严格 UTF-8 → 目标机传统编码（按代码页或区域判定）→ latin1 逐字节保留。
// 最后一级保证猜不到编码时也不丢字节、不塞替换字符。

const CODE_PAGE_ENCODINGS = new Map([
  [936, "gbk"],
  [54936, "gb18030"],
  [950, "big5"],
  [932, "shift_jis"],
  [949, "euc-kr"],
  [874, "windows-874"],
  [1250, "windows-1250"],
  [1251, "windows-1251"],
  [1252, "windows-1252"],
  [1253, "windows-1253"],
  [1254, "windows-1254"],
  [1255, "windows-1255"],
  [1256, "windows-1256"],
  [1257, "windows-1257"],
  [1258, "windows-1258"]
  // 65001 即 UTF-8，无需兜底，故不出现在表中
]);

const CULTURE_ENCODINGS = [
  [/^zh[-_](cn|sg|hans)/i, "gbk"],
  [/^zh[-_](tw|hk|mo|hant)/i, "big5"],
  [/^ja/i, "shift_jis"],
  [/^ko/i, "euc-kr"]
];

/** 由 Windows 控制台代码页推断传统编码；UTF-8 或未知代码页返回 null。 */
export function encodingFromCodePage(codePage) {
  const page = Number(codePage);
  return Number.isFinite(page) ? CODE_PAGE_ENCODINGS.get(page) ?? null : null;
}

/** 由区域名称推断传统编码，用于代码页不可用的场景（如仅能取到 CultureInfo）。 */
export function encodingFromCulture(culture) {
  const name = String(culture ?? "").trim();
  if (!name) return null;
  const hit = CULTURE_ENCODINGS.find(([pattern]) => pattern.test(name));
  return hit ? hit[1] : null;
}

/**
 * 由探测到的控制台代码页 + 区域共同判定兜底编码。
 * 代码页已明确为 UTF-8（65001）时不启用兜底，避免把正常的 UTF-8 输出再按 GBK 解一遍。
 */
export function encodingFromWindowsProbe(codePage, culture) {
  const page = Number(codePage);
  if (Number.isFinite(page)) {
    if (page === 65001) return null;
    const mapped = CODE_PAGE_ENCODINGS.get(page);
    if (mapped) return mapped;
  }
  return encodingFromCulture(culture);
}

/** 编码名是否被当前 Node 的 ICU 支持；不支持时返回 null，由调用方降级。 */
function createDecoder(label) {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

// 最后一级兜底：逐字节映射，绝不抛错、绝不产生替换字符。
const BYTE_PRESERVING = {
  decode(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? []);
    return bytes.length ? bytes.toString("latin1") : "";
  }
};

/**
 * 解码一段完整输出。
 * @param {Buffer|Uint8Array|string} buffer
 * @param {string|null} [fallback] 目标机的传统编码，如 "gbk"
 */
export function decodeOutput(buffer, fallback) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (bytes.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 非合法 UTF-8，继续按目标机传统编码解码
  }
  const legacy = createDecoder(fallback);
  if (legacy) return legacy.decode(bytes);
  return BYTE_PRESERVING.decode(bytes);
}

/**
 * 流式解码器：实时日志按 UTF-8 增量解码；一旦遇到非法序列就整体切到传统编码。
 *
 * 注意：切换前已经实时输出的片段不会重写（避免日志重复），因此最终结果必须以
 * decodeOutput(原始字节) 为准——exec 层即按这个约定组装返回值。
 */
export function createOutputDecoder(fallback) {
  const strict = new TextDecoder("utf-8", { fatal: true });
  let legacy = createDecoder(fallback);
  let switched = false;
  let effectiveEncoding = "utf-8";

  return {
    get switched() {
      return switched;
    },
    get effectiveEncoding() {
      return effectiveEncoding;
    },
    write(chunk) {
      if (switched) return legacy.decode(chunk, { stream: true });
      try {
        return strict.decode(chunk, { stream: true });
      } catch {
        switched = true;
        if (!legacy) {
          legacy = BYTE_PRESERVING;
          effectiveEncoding = "latin1";
        } else {
          effectiveEncoding = fallback;
        }
        return legacy.decode(chunk, { stream: true });
      }
    },
    end() {
      if (switched) return legacy.decode();
      try {
        return strict.decode();
      } catch {
        return "";
      }
    }
  };
}
