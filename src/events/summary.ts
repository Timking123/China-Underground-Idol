import type { EventChangeSummary } from "./revisions.ts";

// 由构建器从同版台账提取。非打包测试和旧页没有摘要时仍使用字段核验记录。
declare const __EVENT_CHANGE_SUMMARIES__: Record<string,EventChangeSummary>;
export function eventChange(id:string) {
 const item=typeof __EVENT_CHANGE_SUMMARIES__ === "undefined" ? undefined : __EVENT_CHANGE_SUMMARIES__[id];
 if (!item || item.withdrawn || !item.messages.length) return null;
 return item;
}
export function changeText(summary:EventChangeSummary) {
 return "变更 · 第 "+summary.sequence+" 版 · "+summary.messages[0]+
 (summary.messages.length>1?"（另有 "+(summary.messages.length-1)+" 项）":"");
}
