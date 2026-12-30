// 离线地图通过普通 script 同步取完整历史快照。仅转换发布副本，不改变维护源、
// 目录 JSON 和按团加载的分包。重复片段用 LZ77 回引，避免依赖联网、异步解码或 eval。
const alphabet =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

// 按 UTF-16 码元回引，三位距离、两位长度。固定窗口和查找上限约束内存和最坏开销。
function encode(text) {
  const windowSize = 1 << 18;
  const heads = new Int32Array(1 << 19).fill(-1);
  const previous = new Int32Array(windowSize);
  const bucket = (i) =>
    (Math.imul(text.charCodeAt(i), 6599) ^
      Math.imul(text.charCodeAt(i + 1), 977) ^
      Math.imul(text.charCodeAt(i + 2), 331) ^
      Math.imul(text.charCodeAt(i + 3), 89) ^
      text.charCodeAt(i + 4)) &
    (heads.length - 1);
  const tokens = [];
  let start = 0;
  for (let i = 0; i < text.length;) {
    let length = 0,
      distance = 0;
    const limit = Math.min(text.length - i, 4095);
    for (
      let p = heads[bucket(i)], step = 0;
      p >= 0 && i - p < windowSize && step < 16;
      p = previous[p & (windowSize - 1)], step++
    ) {
      if (text[p + length] !== text[i + length]) continue;
      let n = 0;
      while (n < limit && text[p + n] === text[i + n]) n++;
      if (n > length) {
        length = n;
        distance = i - p;
        if (length === limit) break;
      }
    }
    if (length > 6) {
      tokens.push(
        text.slice(start, i).replaceAll("~", "~~"),
        "~",
        alphabet[distance >> 12],
        alphabet[(distance >> 6) & 63],
        alphabet[distance & 63],
        alphabet[length >> 6],
        alphabet[length & 63],
      );
      start = i + length;
    } else length = 1;
    for (let j = 0; j < length; j++, i++) {
      const key = bucket(i);
      previous[i & (windowSize - 1)] = heads[key];
      heads[key] = i;
    }
  }
  tokens.push(text.slice(start).replaceAll("~", "~~"));
  return tokens.join("");
}

// 此函数同时供生成端逐码校验与离线浏览器使用，不闭包引用构建环境。
function expand(text, size, digits) {
  const result = new Uint16Array(size);
  let pos = 0,
    i = 0;
  function digit() {
    const index = digits.indexOf(text[i++]);
    if (index < 0) throw Error("离线档案编码无效");
    return index;
  }
  while (i < text.length) {
    const ch = text.charCodeAt(i++);
    if (ch !== 126 || text[i] === "~") {
      if (ch === 126) i++;
      result[pos++] = ch;
    } else {
      const distance = (digit() << 12) + (digit() << 6) + digit();
      const length = (digit() << 6) + digit();
      if (!distance || distance > pos || length < 7 || pos + length > size)
        throw Error("离线档案回引越界");
      for (let j = 0; j < length; j++) {
        result[pos] = result[pos - distance];
        pos++;
      }
    }
  }
  if (pos !== size) throw Error("离线档案长度不符");
  let value = "";
  for (let p = 0; p < size; p += 8192)
    value += String.fromCharCode(...result.subarray(p, p + 8192));
  return value;
}

export function archiveJson(bytes) {
  const script = bytes.toString("utf8");
  const match = /^\s*window\.IDOL_MAP_DATA\s*=\s*([\s\S]*?)\s*;?\s*$/u.exec(
    script,
  );
  if (!match || !Buffer.from(script).equals(bytes))
    throw Error("离线档案格式无效");
  return match[1];
}

export function compactArchive(bytes) {
  const json = archiveJson(bytes);
  JSON.parse(json);
  const packed = encode(json);
  if (expand(packed, json.length, alphabet) !== json)
    throw Error("离线档案与源数据不一致");
  const encoded = JSON.stringify(packed).replace(
    /[<>\u2028\u2029]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const decode = expand.toString().replaceAll("\r\n", "\n");
  const output = Buffer.from(
    "window.IDOL_MAP_DATA=JSON.parse((" +
      decode +
      ")(" +
      encoded +
      "," +
      json.length +
      ',"' +
      alphabet +
      '"));\n',
  );
  return output.length < bytes.length ? output : bytes;
}
