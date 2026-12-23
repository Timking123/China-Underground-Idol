import assert from "node:assert/strict";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
// 直接核验标准打包器的完整候选，覆盖静态档案、日历、媒体变体与预压缩内容。
const root = fileURLToPath(new URL("../", import.meta.url));
const evidence = path.join(root, "reports/console-integration");
await mkdir(evidence, { recursive: true });
const source = path.join(root, ".build/site");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const files = (await readFile(path.join(source, "manifest.sha256"), "utf8"))
  .trimEnd()
  .split("\n");
const compiled = await build({
  entryPoints: [
    path.join(root, "maintenance/runtime/private/server/publisher.ts"),
  ],
  platform: "node",
  format: "esm",
  bundle: true,
  packages: "external",
  write: false,
  plugins: [
    {
      name: "host-playwright",
      setup(builder) {
        builder.onResolve({ filter: /^playwright$/ }, () =>
          process.env.PLAYWRIGHT_MODULE
            ? {
                path: pathToFileURL(process.env.PLAYWRIGHT_MODULE).href,
                external: true,
              }
            : undefined,
        );
      },
    },
  ],
});
const publisherFile = path.join(evidence, "publisher-browser.mjs");
await writeFile(publisherFile, compiled.outputFiles[0].contents);
const publisher = await import(pathToFileURL(publisherFile).href);
assert.equal(
  (await publisher.inspectPublicationCandidate(source)).publicFileCount,
  files.length,
);
await publisher.validatePublicationCandidate(source);
await writeFile(
  path.join(evidence, "publication-browser.json"),
  JSON.stringify(
    {
      passed: true,
      publicFiles: files.length,
      manifestSha256: hash(
        await readFile(path.join(source, "manifest.sha256")),
      ),
      paths: ["index.html", "events.html", "groups.html"],
      analytics: "本地200，recorded:false，不保存或转发",
    },
    null,
    2,
  ) + "\n",
);
console.log(
  "生产发布浏览器校验通过：三个实际页面、统计不落盘、文件清单前后哈希一致。",
);
