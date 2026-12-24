import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

// 原始坐标至多六位小数。拒绝舍入、额外维度以及超出经纬度范围的输入。
function integer(value, limit) {
  const scaled = Math.round(value * 1e6);
  if (
    !Number.isFinite(value) ||
    Math.abs(value) > limit ||
    !Object.is(scaled / 1e6, value) ||
    Object.is(value, -0)
  )
    throw new Error("底图坐标无法无损编码为百万分之一度");
  return scaled;
}

// 最大经度差为 360 × 10⁶。符号移至最低位后，每个可打印字符存 5 位与续位。
function delta(value) {
  let bits = (value << 1) ^ (value >> 31);
  let text = "";
  while (bits >= 32) {
    text += String.fromCharCode(95 + (bits & 31));
    bits >>>= 5;
  }
  return text + String.fromCharCode(63 + bits);
}

export function compactGeography(map) {
  const indices = new Map();
  let encoded = "";
  let x = 0;
  let y = 0;
  function index(point) {
    if (!Array.isArray(point) || point.length !== 2)
      throw new Error("底图需要二维坐标");
    const lon = integer(point[0], 180);
    const lat = integer(point[1], 90);
    const key = `${lon},${lat}`;
    const known = indices.get(key);
    if (known !== undefined) return known;
    const id = indices.size;
    indices.set(key, id);
    encoded += delta(lon - x) + delta(lat - y);
    x = lon;
    y = lat;
    return id;
  }

  // 用闭区间保留点顺序，同一段省界反向出现时只需交换起止索引。
  function ranges(coords) {
    if (typeof coords[0]?.[0] !== "number") return coords.map(ranges);
    const runs = [];
    for (const point of coords) {
      const id = index(point);
      const start = runs.at(-2);
      const end = runs.at(-1);
      if ((end >= start && id === end + 1) || (end <= start && id === end - 1))
        runs[runs.length - 1] = id;
      else runs.push(id, id);
    }
    return runs;
  }

  const features = map.features.map((feature) => {
    const { geometry } = feature;
    if (geometry.type === "Point") return feature;
    return {
      ...feature,
      geometry: { ...geometry, coordinates: ranges(geometry.coordinates) },
    };
  });
  return { encoded, map: { ...map, features } };
}

// 构建端和浏览器共用同一个无外部依赖的解码函数，原样保留地理符号和全部属性。
export function expandGeography({ encoded, map }) {
  let cursor = 0;
  function read() {
    let bits = 0;
    let shift = 0;
    let digit;
    do {
      digit = encoded.charCodeAt(cursor++) - 63;
      bits |= (digit & 31) << shift;
      shift += 5;
    } while (digit >= 32);
    return (bits >>> 1) ^ -(bits & 1);
  }

  const points = [];
  let x = 0;
  let y = 0;
  while (cursor < encoded.length) {
    x += read();
    y += read();
    points.push([x / 1e6, y / 1e6]);
  }

  function expand(runs) {
    if (typeof runs[0] !== "number") return runs.map(expand);
    const line = [];
    for (let i = 0; i < runs.length; i += 2) {
      const first = runs[i];
      const last = runs[i + 1];
      const step = first <= last ? 1 : -1;
      for (let j = first; j !== last + step; j += step)
        line.push([...points[j]]);
    }
    return line;
  }

  return {
    ...map,
    features: map.features.map((feature) => {
      const { geometry } = feature;
      if (geometry.type === "Point") return feature;
      return {
        ...feature,
        geometry: { ...geometry, coordinates: expand(geometry.coordinates) },
      };
    }),
  };
}

export function compactGeographyPlugin() {
  return {
    name: "compact-geography",
    setup(builder) {
      builder.onLoad(
        {
          filter: /[\\/]data[\\/]geography[\\/]basemap\.cn\.v1\.json$/,
          namespace: "file",
        },
        async ({ path }) => {
          const original = JSON.parse(await readFile(path, "utf8"));
          const packed = JSON.stringify(compactGeography(original));
          if (!isDeepStrictEqual(expandGeography(JSON.parse(packed)), original))
            throw new Error("压缩底图与原始地理数据不一致");
          return {
            loader: "js",
            contents: `export default (${expandGeography})(${packed});`,
          };
        },
      );
    },
  };
}
