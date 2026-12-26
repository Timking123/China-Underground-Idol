import { readCatalog } from "../catalog/runtime";
import rawDataset from "../../data/events.v1.json";
import { validateEventDataset } from "../events/model";
import { mountContribute, parseContributionContext } from "./contribute";
import { mountOnlineContribution } from "./online";
import { correctionQuery, resolveField } from "./correction";
import { fieldVersion } from "./field-version";
import type { ContributionContext } from "./contribute";

// 即使资料脚本失败，手动草稿仍可用；预填只使用通过校验的公开对象。
declare const __CITY_VERIFIED_VENUES__: Record<string, string>;
const catalog = readCatalog();
const groups = catalog.valid ? catalog.data.groups : [];
const dataset = validateEventDataset(
  rawDataset,
  groups.map((group) => group.id),
);
async function context(): Promise<ContributionContext | null> {
  const ref = correctionQuery(window.location.search);
  if (ref) {
    if (!dataset.valid || !catalog.valid) return null;
    const resolved = resolveField(ref, {
      groups,
      venueEvidence:
        typeof __CITY_VERIFIED_VENUES__ !== "undefined"
          ? __CITY_VERIFIED_VENUES__
          : undefined,
      archiveDate: catalog.data.archiveDate,
      ...dataset.data,
    });
    if (resolved) {
      const version = await fieldVersion(resolved.material);
      return {
        state: "valid",
        kind: ref.kind === "event" ? "event" : "error",
        target: ref.id,
        correction: { snapshot: resolved.snapshot, version },
      };
    }
  }
  return parseContributionContext(
    window.location.search,
    groups,
    dataset.valid ? dataset.data.events : [],
    window.location.href,
  );
}
// 草稿先完成预填与事件绑定，在线状态随后挂载，离线提示不会被覆盖。
void context()
  .catch(() => null)
  .then((input) => {
    mountContribute(document, input ?? { state: "none" });
    if (!input) {
      // 缺少资料或无法计算版本时只保留手动草稿，不将字段纠错降为无版本在线投稿。
      const notice = document.getElementById("draft-context");
      if (notice) {
        notice.hidden = false;
        notice.textContent =
          "当前页面无法核对资料版本，请重新加载后再纠错。仍可手动填写邮件草稿，尚未发送。";
      }
      return;
    }
    let accessible = false;
    try {
      accessible = Boolean(window.crypto);
    } catch {
      // 受限浏览器也可能直接拒绝读取全局对象，已生成的字段版本仍可供草稿使用。
    }
    if (!accessible) {
      const status = document.getElementById("draft-status");
      if (status)
        status.textContent = "当前浏览器可生成邮件草稿，暂不支持直接提交。";
      return;
    }
    mountOnlineContribution(document, input.correction);
  });
