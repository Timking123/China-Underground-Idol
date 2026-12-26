import type {
  ApiResult,
  ConsoleSettings,
  FeedbackInput,
  FeedbackKind,
} from "../admin/contracts";
import { element } from "../groups/dom";
import { buildMailDraft, type ContributionContext } from "./contribute";
import { correctionError } from "./correction";
import { statusLabels, type FeedbackStatus } from "../admin/contracts";

/** 在线提交与邮件草稿共用输入；只在点击时发送，不保存草稿到浏览器存储。 */
export function mountOnlineContribution(
  root: Document,
  correction?: ContributionContext["correction"],
): void {
  const form = root.querySelector<HTMLFormElement>("#contribute-form");
  const fields = root.querySelector<HTMLFieldSetElement>("#draft-fields");
  const status = root.querySelector<HTMLElement>("#draft-status");
  const view = root.defaultView;
  if (!form || !fields || !status || !view) return;
  // 同时限时等响应头和正文。即使内嵌浏览器忽略中止，迟到的回执也不会覆盖重试结果。
  const request = async <T>(path: string, ms: number, init: RequestInit) => {
    const controller = new AbortController();
    let timer = 0;
    const expiry = new Promise<never>((_, reject) => {
      timer = view.setTimeout(() => {
        reject(new Error("等待回执超时"));
        controller.abort();
      }, ms);
    });
    try {
      const read = async () => {
        const response = await view.fetch(path, {
          ...init,
          signal: controller.signal,
        });
        return { response, result: (await response.json()) as ApiResult<T> };
      };
      return await Promise.race([read(), expiry]);
    } finally {
      view.clearTimeout(timer);
    }
  };
  const draftButton = fields.querySelector<HTMLButtonElement>(
    "button[type=submit]",
  );
  if (!draftButton || root.querySelector("#online-submit")) return;
  draftButton.textContent = "生成邮件草稿";
  draftButton.classList.remove("content-button-primary");
  const submit = element(
    "button",
    "直接提交反馈",
    "content-button content-button-primary",
  );
  submit.id = "online-submit";
  submit.type = "button";
  submit.disabled = true;
  const contactField = element("div", "", "content-field");
  const contactLabel = element("label", "联系方式（选填，仅管理员可见）");
  contactLabel.htmlFor = "online-contact";
  const contact = element("input");
  contact.id = "online-contact";
  contact.maxLength = 160;
  contact.autocomplete = "off";
  contact.placeholder = "邮箱或你希望使用的联系渠道";
  contactField.append(
    contactLabel,
    contact,
    element("small", "仅在需要补充核实时使用，不会公开展示。"),
  );
  const consentLabel = element("label", "", "online-consent");
  const consent = element("input");
  consent.type = "checkbox";
  consent.id = "online-consent";
  consentLabel.append(
    consent,
    correction
      ? "我已阅读隐私说明，同意将本条建议交给编辑核对。"
      : "我已阅读隐私说明，同意将本次反馈和选填联系方式提交给管理员核查。",
  );
  const notice = element(
    "p",
    "网页提交内容会加密保存，仅管理员可见；用于防滥用的 IP 最长保存 90 天。",
    "content-hint",
  );
  const privacy = element("a", "查看隐私说明");
  privacy.href = "about.html#privacy";
  notice.append(" ", privacy);
  const trap = element("input");
  trap.name = "website";
  trap.type = "text";
  trap.hidden = true;
  trap.tabIndex = -1;
  trap.autocomplete = "off";
  trap.setAttribute("aria-hidden", "true");
  for (const node of [
    ...(correction ? [] : [contactField]),
    consentLabel,
    notice,
    trap,
    submit,
  ])
    fields.insertBefore(node, draftButton);
  let busy = false;
  let available = false;
  let interacted = false;
  // 超时不代表服务器未收到：相同载荷的重试沿用编号，修改后才生成新编号。
  let attempt:
    | {
        signature: string;
        requestId: string;
        accepted: boolean;
        receipt?: string;
      }
    | undefined;
  const input = (selector: string): string =>
    root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
      ?.value ?? "";
  const edited = (): void => {
    interacted = true;
    if (busy) return;
    submit.disabled = !available;
    status.textContent = available
      ? "当前输入尚未提交。可直接提交给管理员，或生成邮件草稿自行发送。"
      : "当前输入尚未提交。可生成邮件草稿自行发送。";
  };
  form.addEventListener("input", edited);
  form.addEventListener("change", edited);
  form.addEventListener("submit", () => {
    interacted = true;
  });
  submit.addEventListener("click", () => {
    if (busy || !available || !form.reportValidity()) return;
    interacted = true;
    if (!consent.checked) {
      status.textContent = "请先勾选投稿隐私说明，再直接提交。";
      consent.focus();
      return;
    }
    const values = {
      kind: input("#draft-kind") as FeedbackKind,
      target: input("#draft-target"),
      source: input("#draft-source"),
      details: input("#draft-details"),
      contact: contact.value,
      consent: true,
      website: trap.value,
      ...(correction
        ? {
            correction: {
              kind: correction.snapshot.kind,
              id: correction.snapshot.id,
              field: correction.snapshot.field,
              version: correction.version,
              reason: input("#correction-reason"),
            },
          }
        : {}),
    };
    try {
      if (correction && values.correction) {
        const error = correctionError(
          correction.snapshot,
          values.details,
          values.correction.reason,
          values.source,
        );
        if (error) throw new Error(error);
        if (values.details.trim() === correction.snapshot.before?.trim())
          throw new Error("建议与现值相同，请核对。");
      }
      buildMailDraft(values);
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : "请检查输入。";
      return;
    }
    const signature = JSON.stringify(values);
    if (attempt?.signature !== signature)
      attempt = {
        signature,
        requestId: view.crypto.randomUUID(),
        accepted: false,
      };
    if (attempt.accepted) {
      status.textContent =
        attempt.receipt ?? "这份内容已经提交，请等待管理员核查。";
      submit.disabled = true;
      return;
    }
    const current = attempt;
    const payload: FeedbackInput = { ...values, requestId: current.requestId };
    busy = true;
    fields.disabled = true;
    form.setAttribute("aria-busy", "true");
    status.textContent = "正在提交，请稍候…";
    void request<{
      id: string;
      status: FeedbackStatus;
      duplicate: boolean;
      requestId?: string;
    }>("/api/v1/feedback", 15000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      body: JSON.stringify(payload),
    })
      .then(({ response, result }) => {
        if (
          !response.ok &&
          result?.code === response.status &&
          [400, 404, 409, 429, 503].includes(response.status)
        ) {
          status.textContent =
            (
              {
                400: correction
                  ? "建议或出处未通过校验，请检查输入。"
                  : "反馈未通过校验，请检查内容和来源。",
                404: correction
                  ? "该条目已不在当前资料中，请返回原页核对。"
                  : "投稿入口暂不可用，可生成邮件草稿。",
                409: correction
                  ? "资料或提交编号已变化，请先复制建议，再刷新核对现值。"
                  : "提交编号已用于其他内容，请核对原反馈或改用邮件。",
                429: "提交过于频繁，请稍后再试。",
                503: correction
                  ? "暂时无法核对资料，可生成邮件草稿。"
                  : "网页投稿暂不可用，可生成邮件草稿。",
              } as Record<number, string>
            )[response.status] +
            (correction ? " 输入已保留。" : " 内容已保留。");
          return;
        }
        if (
          !response.ok ||
          result?.code !== 0 ||
          typeof result.data?.id !== "string" ||
          !/^[a-f0-9]{24}$/u.test(result.data.id) ||
          (result.data.requestId !== undefined &&
            result.data.requestId !== current.requestId) ||
          (correction &&
            (!Object.hasOwn(statusLabels, result.data.status) ||
              typeof result.data.duplicate !== "boolean"))
        )
          throw new Error("提交结果暂未确认");
        current.accepted = true;
        status.textContent = `已提交。反馈编号：${result.data.id}。内容仅供管理员核查，不会自动公开；如需追问，请保留编号。`;
        if (correction)
          status.textContent =
            (result.data.duplicate ? "相同建议已受理" : "已提交") +
            " · " +
            statusLabels[result.data.status] +
            "。反馈编号：" +
            result.data.id +
            "。编辑核对后处理，不会自动公开。";
        current.receipt = status.textContent;
        const resultPanel = root.querySelector<HTMLElement>("#draft-result");
        if (resultPanel) resultPanel.hidden = true;
      })
      .catch(() => {
        status.textContent =
          "提交结果暂未确认。内容已保留；可重试本次提交，或生成邮件草稿自行发送。";
      })
      .finally(() => {
        busy = false;
        fields.disabled = false;
        form.removeAttribute("aria-busy");
        submit.disabled = current.accepted || !available;
      });
  });
  if (
    !["https:", "http:"].includes(view.location.protocol) ||
    !view.crypto.randomUUID
  ) {
    status.textContent = "离线访问可生成邮件草稿；直接提交请打开在线网站。";
    return;
  }
  void request<ConsoleSettings & { fieldCorrections?: boolean }>(
    "/api/v1/public-config",
    10000,
    {
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    },
  )
    .then(({ response, result }) => {
      if (
        !response.ok ||
        result?.code !== 0 ||
        typeof result.data?.acceptFeedback !== "boolean" ||
        (correction && result.data.fieldCorrections !== true)
      )
        throw new Error("投稿接口不可用");
      available = result.data.acceptFeedback;
      submit.disabled = !available;
      if (
        typeof result.data.feedbackNotice === "string" &&
        result.data.feedbackNotice.length <= 500 &&
        result.data.feedbackNotice
      ) {
        const message = element(
          "p",
          result.data.feedbackNotice,
          "content-callout",
        );
        form.before(message);
      }
      if (!interacted)
        status.textContent = available
          ? "填写后可直接提交给管理员，也可以选择生成邮件草稿。"
          : "暂时暂停接收网页反馈，可以生成邮件草稿联系管理员。";
    })
    .catch(() => {
      if (!interacted)
        status.textContent =
          "网页提交暂不可用。输入仍可用于生成邮件草稿，请自行发送。";
    });
}
