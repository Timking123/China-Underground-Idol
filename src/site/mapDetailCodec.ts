// 在线详情与首屏整档含大量相同字段。将首屏整档作为只读前缀，
// 每个分包独立解码，不需要再下载公用数据、其他团档或离线脚本。
const digits =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
const prefix = "lz1:";
const limit = 65_536;

// 只在构建端调用。以 UTF-16 码元为单位，回引距离三位，长度一位或 ! 加两位。
// 每次最多比较 32 个候选，相同键过多时限制查找成本。浏览器构建会移除此函数。
export function packMapDetail(detail: object, base: string): object | string {
  const raw = JSON.stringify(detail);
  if (!base || base.length > limit || raw.length > limit) return detail;
  const text = base + raw;
  const heads = new Map<string, number>();
  const previous = new Int32Array(text.length);
  let encoded = prefix;
  let start = base.length;
  for (let i = 0; i + 5 <= text.length; i++) {
    const key = text.slice(i, i + 5);
    const head = heads.get(key) ?? -1;
    previous[i] = head;
    heads.set(key, i);
    if (i < start) continue;
    let length = 0,
      distance = 0;
    const end = Math.min(4095, text.length - i);
    for (
      let pos = head, step = 0;
      pos >= 0 && step < 32;
      pos = previous[pos], step++
    ) {
      let n = 5;
      while (n < end && text[pos + n] === text[i + n]) n++;
      if (n > length) {
        length = n;
        distance = i - pos;
        if (length === end) break;
      }
    }
    if (length < 6) continue;
    encoded +=
      text.slice(start, i).replaceAll("~", "~~") +
      "~" +
      digits[distance >> 12] +
      digits[(distance >> 6) & 63] +
      digits[distance & 63] +
      (length >= 64 ? "!" + digits[length >> 6] : "") +
      digits[length & 63];
    start = i + length;
  }
  encoded += text.slice(start).replaceAll("~", "~~");
  if (encoded.length >= raw.length) return detail;
  if (JSON.stringify(unpackMapDetail(encoded, base)) !== raw)
    throw Error("地图分包与原档案不一致");
  return encoded;
}

// 旧版对象按原路交校验。新版解码只负责恢复 JSON，身份及版本仍由地图入口逐团核验。
export function unpackMapDetail(input: unknown, base: string): unknown {
  if (typeof input !== "string") return input;
  if (
    !input.startsWith(prefix) ||
    !base ||
    base.length > limit ||
    input.length > limit
  )
    throw Error("地图分包编码无效");
  const text = input;
  const buffer = new Uint16Array(limit);
  let cursor = prefix.length,
    size = 0;
  function digit() {
    const value = digits.indexOf(text[cursor++]);
    if (value < 0) throw Error("地图分包编码无效");
    return value;
  }
  while (cursor < text.length) {
    const ch = text.charCodeAt(cursor++);
    if (size >= limit) throw Error("地图分包展开越界");
    if (ch !== 126 || text[cursor] === "~") {
      if (ch === 126) cursor++;
      buffer[size++] = ch;
      continue;
    }
    const distance = (digit() << 12) + (digit() << 6) + digit();
    const long = text[cursor] === "!";
    if (long) cursor++;
    const length = long ? (digit() << 6) + digit() : digit();
    if (
      !distance ||
      distance > base.length + size ||
      length < (long ? 64 : 6) ||
      size + length > limit
    )
      throw Error("地图分包回引越界");
    for (let j = 0; j < length; j++) {
      const p = size - distance;
      buffer[size++] = p < 0 ? base.charCodeAt(base.length + p) : buffer[p];
    }
  }
  let raw = "";
  for (let p = 0; p < size; p += 8192)
    raw += String.fromCharCode(...buffer.subarray(p, Math.min(p + 8192, size)));
  return JSON.parse(raw);
}
