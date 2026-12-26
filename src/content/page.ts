import { readCatalog } from "../catalog/runtime";
import rawDataset from "../../data/events.v1.json";
import { validateEventDataset } from "../events/model";
import { mountContribute, parseContributionContext } from "./contribute";
import { mountOnlineContribution } from "./online";
import { correctionQuery, resolveField } from "./correction";
import type { ContributionContext } from "./contribute";

// 即使资料脚本失败，手动草稿仍可用；预填只使用通过校验的公开对象。
declare const __CITY_VERIFIED_VENUES__: Record<string, string>;
const catalog = readCatalog();
const groups = catalog.valid ? catalog.data.groups : [];
const dataset = validateEventDataset(
  rawDataset,
  groups.map((group) => group.id),
);
async function context(): Promise<ContributionContext> {
  const ref = correctionQuery(window.location.search);
  if (ref && dataset.valid && catalog.valid) {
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
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(resolved.material),
      );
      const version = Array.from(new Uint8Array(bytes), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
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
  .catch((): ContributionContext => ({ state: "invalid" }))
  .then((input) => {
    mountContribute(document, input);
    mountOnlineContribution(document, input.correction);
  });
