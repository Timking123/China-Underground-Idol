import type { ContributionContext } from "./contribute.ts";
import {
  displayValue,
  eventStatuses,
  fieldLabel,
  fieldLabels,
  fieldPage,
  manualReview,
  sourceTime,
} from "./correction.ts";

/** 沿用原表单、隐私同意和邮件回退；不把链接参数填作证据。 */
export function configureCorrection(
  root: Document,
  { snapshot: ref, version }: NonNullable<ContributionContext["correction"]>,
) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) =>
    root.getElementById(id) as T;
  const label = (id: string) =>
    root.querySelector<HTMLLabelElement>('label[for="' + id + '"]')!;
  root.body.classList.add("field-contribution");
  root.querySelector("h1")!.textContent = "补充一项资料";
  get("draft-fields").querySelector("legend")!.textContent =
    "01 / 核对现有记录";
  for (const id of ["draft-kind", "draft-target"])
    get(id).closest<HTMLElement>(".content-field")!.hidden = true;
  get("correction-card").hidden = false;
  get<HTMLAnchorElement>("correction-back").href = fieldPage(ref);
  get("correction-title").textContent = ref.title + " · " + fieldLabel(ref);
  const badge = get("correction-version");
  badge.textContent = "版本 " + version.slice(0, 10);
  badge.title = version;
  const current = get("correction-current");
  current.textContent = "当前记录　" + displayValue(ref, ref.before);
  if ((ref.before?.length ?? 0) > 80) current.tabIndex = 0;
  const links = get("correction-references");
  links.hidden = !ref.sources.length;
  for (const source of ref.sources) {
    const anchor = root.createElement("a");
    anchor.href = source.url;
    anchor.rel = "noopener noreferrer";
    anchor.target = "_blank";
    anchor.textContent = source.label + " ↗";
    const line = root.createElement("p");
    line.append(anchor, " · " + sourceTime(source.observedAt));
    links.append(line);
  }
  const choices = get("correction-alternatives");
  const toggle = get("correction-switch");
  toggle.addEventListener("click", () => {
    choices.hidden = !choices.hidden;
    toggle.setAttribute("aria-expanded", String(!choices.hidden));
  });
  for (const [field, text] of Object.entries(fieldLabels[ref.kind])) {
    if (field === ref.field) continue;
    const anchor = root.createElement("a");
    anchor.textContent = text;
    anchor.href =
      "contribute.html?" +
      new URLSearchParams({ kind: ref.kind, id: ref.id, field });
    choices.append(anchor);
  }
  const original = get<HTMLTextAreaElement>("draft-details");
  let suggestion: HTMLTextAreaElement | HTMLSelectElement | HTMLInputElement =
    original;
  original.maxLength = 1000;
  original.rows = 3;
  original.placeholder = "写出建议改成的内容";
  if (ref.kind === "event" && ref.field === "status") {
    const select = root.createElement("select");
    for (const [key, text] of Object.entries({
      "": "请选择",
      ...eventStatuses,
    })) {
      const option = root.createElement("option");
      option.value = key;
      option.textContent = text;
      select.append(option);
    }
    suggestion = select;
  } else if (
    ref.kind === "event" &&
    ["date", "startsAt", "opensAt", "endsAt"].includes(ref.field)
  ) {
    const input = root.createElement("input");
    input.type = ref.field === "date" ? "date" : "time";
    suggestion = input;
  }
  if (suggestion !== original) {
    suggestion.id = original.id;
    suggestion.required = true;
    suggestion.setAttribute("aria-describedby", "details-help");
    original.replaceWith(suggestion);
  }
  label("draft-details").textContent = "建议的" + fieldLabel(ref) + "（必填）";
  get("details-help").textContent =
    ref.field === "performers"
      ? "请逐项说明新增、退出或错绑。单团退出不会自动取消整场。"
      : suggestion === original
        ? "最多 1000 字。仅填写公开资料。"
        : "请按主办方公布的日期或时间填写，入场与开演分开核对。";
  if (ref.kind === "event" && ref.field === "status")
    get("details-help").textContent = "售罄、单团退出与整场取消请分开核对。";
  const source = get<HTMLInputElement>("draft-source");
  source.required = true;
  label("draft-source").textContent = "公开原文链接（必填）";
  get("source-help").textContent =
    "请贴主办方、团体或场馆的原帖。只接受公开 HTTP / HTTPS 链接，最多 800 字。";
  source
    .closest(".content-field")!
    .before(suggestion.closest(".content-field")!);
  get("reason-field").hidden = false;
  const reason = get<HTMLTextAreaElement>("correction-reason");
  function updateReason() {
    reason.required = manualReview(ref, suggestion.value, reason.value);
    label(reason.id).textContent = reason.required
      ? "修改理由（必填，须人工复核）"
      : "修改理由（选填）";
  }
  updateReason();
  suggestion.addEventListener("input", updateReason);
  reason.addEventListener("input", updateReason);
  return suggestion;
}
