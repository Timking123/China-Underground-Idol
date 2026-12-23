import data from "./variants.json";

interface Variant {
  src: string;
  width: number;
  height: number;
}
interface ImageEntry {
  width: number;
  height: number;
  variants: Variant[];
}
// 普通开发环境保留可审阅的完整变体表。发布时每张图只存一次内容标识。
declare const __IMAGE_INDEX__: Record<
  string,
  [number, number, string, ...number[]]
>;
const compressed =
  typeof __IMAGE_INDEX__ === "undefined" ? null : __IMAGE_INDEX__;
const images: Record<string, ImageEntry> =
  typeof __IMAGE_INDEX__ === "undefined" ? data : Object.create(null);
function imageFor(src: string) {
  if (Object.hasOwn(images, src)) return images[src];
  if (!compressed || !Object.hasOwn(compressed, src)) return;
  const [width, height, hash, ...sizes] = compressed[src];
  return (images[src] = {
    width,
    height,
    variants: sizes.map((size) => ({
      width: size,
      height: Math.max(1, Math.round((height * size) / width)),
      src: `assets/media-optimized/${hash}-${size}.webp`,
    })),
  });
}

/** prefix 用于目录下的静态页；外链与尚无变体的图片原样降级。 */
export function responsiveImage(
  src: string,
  options: { kind: "avatar" | "card" | "detail"; prefix?: string },
): {
  src: string;
  srcset?: string;
  sizes?: string;
  width?: number;
  height?: number;
} {
  const prefix = options.prefix ?? "";
  const original = src.startsWith("assets/") ? `${prefix}${src}` : src;
  const entry = imageFor(src);
  if (!entry?.variants.length) return { src: original };
  const target = { avatar: 96, card: 320, detail: 640 }[options.kind];
  const selected =
    entry.variants.find((variant) => variant.width >= target) ??
    entry.variants.at(-1)!;
  return {
    src: `${prefix}${selected.src}`,
    srcset: entry.variants
      .map((variant) => `${prefix}${variant.src} ${variant.width}w`)
      .join(", "),
    sizes:
      options.kind === "avatar"
        ? "64px"
        : options.kind === "card"
          ? "(max-width: 600px) calc(100vw - 48px), 320px"
          : "(max-width: 760px) calc(100vw - 48px), 480px",
    width: entry.width,
    height: entry.height,
  };
}
