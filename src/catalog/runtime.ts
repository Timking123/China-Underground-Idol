import { validateCatalog } from "./model";

declare global {
  interface Window {
    IDOL_GROUPS_DATA?: unknown;
  }
}

/** 读取已加载的普通脚本数据，不抓取网络，也不把失败伪装为空列表。 */
export function readCatalog(): ReturnType<typeof validateCatalog> {
  if (typeof window === "undefined" || window.IDOL_GROUPS_DATA === undefined) {
    return { valid: false, errors: ["团体索引未加载，请检查资料脚本后重试。"] };
  }
  return validateCatalog(window.IDOL_GROUPS_DATA);
}

/** 非集成脚本和离线团档共用既有目录。读取完成前不挂载关注，失败仍显示错误。 */
export async function loadScriptCatalog(): Promise<
  ReturnType<typeof readCatalog>
> {
  if (window.IDOL_GROUPS_DATA === undefined) {
    await new Promise<void>((done) => {
      const tag = document.createElement("script");
      const finish = () => {
        clearTimeout(timer);
        tag.remove();
        done();
      };
      const timer = window.setTimeout(finish, 15000);
      tag.src = "assets/groups-data.js";
      tag.onload = tag.onerror = finish;
      document.head.append(tag);
    });
  }
  return readCatalog();
}
