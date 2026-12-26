import { element, link } from "../groups/dom";
import {
  executable,
  publicSource,
  sensitiveContact,
} from "../content/correction";
import type { Feedback, PageResult } from "./contracts";
import {
  editorialFields,
  canClearLocationNotes,
  locationNotesReview,
  ordinaryEventTarget,
  revisionForReload,
  linkedLocationFields,
  editorialFieldLabels,
  editorialStatusLabels,
  type EditorialBaseline,
  type EditorialDetail,
  type EditorialEvidence,
  type EditorialField,
  type EditorialInput,
  type EditorialPatch,
  type EditorialRevision,
} from "./editorial-contracts";

type Api = <T>(endpoint: string, method?: string, body?: unknown) => Promise<T>;
let fieldNumber = 0;
const sourceKinds = {
  official: "团体官宣",
  organizer: "主办方",
  venue: "场馆",
  ticketing: "票务平台",
};
const display = (value: string | null, name?: EditorialField): string => {
  if (name === "status" && value) {
    const labels: Record<string, string> = {
      scheduled: "计划举行",
      unconfirmed: "尚未核实",
      cancelled: "已取消",
      postponed: "已延期",
    };
    return labels[value] ?? value;
  }
  return value === null ? "尚未公布" : value || "（空）";
};
const time = (value: number | string): string =>
  new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
/** 保留旧版已经支持的 UTC 写法。其余合法归档时刻只在提交副本换算，不改动输入框或归档。 */
function utcObservation(value: string): string | undefined {
  const day = value.slice(0, 10);
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u.test(
      value,
    ) ||
    /[+-]14:(?!00$)/u.test(value) ||
    day.startsWith("0000-") ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(day + "T00:00:00Z").toISOString().slice(0, 10) !== day
  )
    return undefined;
  if (/:\d{2}(?:\.\d{3})?Z$/u.test(value)) return value;
  const utc = new Date(value).toISOString();
  return utc.length === 24 && !utc.startsWith("0000-") ? utc : undefined;
}
const requestByteLimit = 24000;
type SessionEvent = EditorialBaseline["events"][number];
/** 同日同城的同名场次也必须能直接区分，缺少时间或场馆时仍保留稳定编号。 */
function sessionLabel(event: SessionEvent): string {
  return [
    event.date,
    event.startsAt ? "开演 " + event.startsAt : "开演待公布",
    ...(event.opensAt ? ["入场 " + event.opensAt] : []),
    event.city ?? "城市待公布",
    event.venue ?? "场馆待公布",
    event.title,
    "ID " + event.id,
  ].join(" · ");
}
function field(
  label: string,
  control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
): HTMLLabelElement {
  const node = element("label", "", "editorial-field");
  const text = element("span", label);
  text.id = `editorial-field-${++fieldNumber}`;
  control.setAttribute("aria-labelledby", text.id);
  node.append(text, control);
  return node;
}
function input(value = "", maxLength = 2000): HTMLInputElement {
  const node = element("input");
  node.value = value;
  node.maxLength = maxLength;
  return node;
}
function button(label: string, action: () => void): HTMLButtonElement {
  const node = element("button", label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
function statusNode(): HTMLParagraphElement {
  const node = element("p", "", "form-status");
  node.setAttribute("role", "status");
  return node;
}
function diffTable(
  rows: {
    field: EditorialField;
    before: string | null;
    after: string | null;
  }[],
  beforeLabel = "当前公开资料",
): HTMLElement {
  const root = element("div", "", "editorial-diff");
  for (const row of rows) {
    const item = element("section", "", "editorial-diff-row");
    item.append(element("h4", editorialFieldLabels[row.field]));
    const before = element("div", "", "editorial-before");
    const after = element("div", "", "editorial-after");
    before.append(
      element("small", beforeLabel),
      element("p", display(row.before, row.field)),
    );
    after.append(
      element(
        "small",
        row.field === "notes" && row.before === row.after
          ? "原样保留"
          : "本次修订",
      ),
      element("p", display(row.after, row.field)),
    );
    item.append(before, after);
    root.append(item);
  }
  return root;
}

export async function renderEditorial(
  api: Api,
  feedback?: Feedback | null,
): Promise<HTMLElement> {
  const root = element("section", "", "panel editorial-workspace");
  root.append(
    element("h2", "活动资料修订"),
    element(
      "p",
      "关联读者投稿，核对来源和差异，再交给维护流程。团体资料继续在投稿与反馈中核实处理。",
      "muted",
    ),
  );
  const [initial, page] = await Promise.all([
    api<EditorialBaseline>("editorial/baseline"),
    api<PageResult<EditorialRevision>>("editorial?page=1"),
  ]);
  let baseline = initial;
  let visiblePage = page;
  function targetLabel(id: string, current = baseline) {
    const event = current.events.find((item) => item.id === id);
    return event ? sessionLabel(event) : "未找到该场次 · ID " + id;
  }
  const actions = element("div", "", "toolbar");
  const workspace = element("div", "", "editorial-detail");
  const list = element("div", "", "editorial-list");
  const listStatus = statusNode();
  const pager = element("div", "", "pagination");
  let listGeneration = 0;
  let detailGeneration = 0;
  let pending = false;
  let activePage = 1;
  function guarded(action: () => void): void {
    if (pending) {
      listStatus.textContent = "正在保存，请稍候。";
      return;
    }
    action();
  }
  function drawList(result: PageResult<EditorialRevision>): void {
    visiblePage = result;
    activePage = result.page;
    list.hidden = false;
    list.replaceChildren();
    if (!result.total)
      list.append(
        element(
          "p",
          "尚无结构化修订。从投稿详情选择“整理活动修订”，或使用投稿编号新建。",
          "empty-state",
        ),
      );
    for (const revision of result.items) {
      const eventTitle =
        revision.baselineSha256 === baseline.baselineSha256
          ? targetLabel(revision.target.id)
          : "资料版本不同，请打开核对 · ID " + revision.target.id;
      const row = button(
        `${editorialStatusLabels[revision.status]} · ${eventTitle} · ${time(revision.updatedAt)}`,
        () =>
          guarded(() => {
            void open(revision.id);
          }),
      );
      row.className = "editorial-list-item";
      list.append(row);
    }
    pager.replaceChildren();
    if (result.total > result.pageSize) {
      const previous = button("上一页", () =>
        guarded(() => {
          void refreshList(result.page - 1);
        }),
      );
      const next = button("下一页", () =>
        guarded(() => {
          void refreshList(result.page + 1);
        }),
      );
      previous.disabled = result.page <= 1;
      next.disabled = result.page * result.pageSize >= result.total;
      pager.append(
        previous,
        element("span", `第 ${result.page} 页 · 共 ${result.total} 条`),
        next,
      );
    }
  }
  function syncBaseline(
    current: EditorialBaseline,
    revision?: EditorialRevision,
  ) {
    if (baseline === current) return;
    baseline = current;
    drawList({
      ...visiblePage,
      items: visiblePage.items.map((item) =>
        revision?.id === item.id ? revision : item,
      ),
    });
  }
  async function refreshList(
    pageNumber = activePage,
    reloadBaseline = false,
  ): Promise<void> {
    const generation = ++listGeneration;
    const previous = baseline;
    try {
      const [result, current] = await Promise.all([
        api<PageResult<EditorialRevision>>(`editorial?page=${pageNumber}`),
        reloadBaseline
          ? api<EditorialBaseline>("editorial/baseline")
          : undefined,
      ]);
      if (generation !== listGeneration) return;
      if (current && baseline === previous) baseline = current;
      drawList(result);
    } catch (error) {
      listStatus.textContent =
        error instanceof Error ? error.message : "无法载入修订";
    }
  }
  async function readDetail(id: string) {
    const detail = await api<EditorialDetail>(`editorial/${id}`);
    const { revision } = detail;
    if (revision.id !== id) throw new Error("修订编号不一致，请刷新后重新核对");
    // 旧窗口可能仍持有另一版同编号场次。重读期间再次换版或活动消失时，保留冲突并禁止通过。
    const matches = (current: EditorialBaseline) =>
      current.baselineSha256 === revision.baselineSha256 &&
      current.events.some((event) => event.id === revision.target.id);
    if (!detail.baselineConflict && matches(baseline))
      return { detail, current: baseline };
    const current = await api<EditorialBaseline>("editorial/baseline");
    return {
      current,
      detail: {
        ...detail,
        baselineConflict: detail.baselineConflict || !matches(current),
      },
    };
  }
  async function open(id: string): Promise<void> {
    const generation = ++detailGeneration;
    workspace.replaceChildren(element("p", "正在读取修订与基线…"));
    try {
      const { detail, current } = await readDetail(id);
      if (generation === detailGeneration) drawDetail(detail, current);
    } catch (error) {
      if (generation === detailGeneration)
        workspace.replaceChildren(
          element("p", error instanceof Error ? error.message : "读取失败"),
        );
    }
  }
  function drawDetail(
    detail: EditorialDetail,
    current: EditorialBaseline,
    retainedNote = "",
  ): void {
    const { revision } = detail;
    syncBaseline(current, revision);
    workspace.replaceChildren();
    const title = element(
      "h3",
      `${editorialStatusLabels[revision.status]} · 第 ${revision.version} 版`,
    );
    title.tabIndex = -1;
    workspace.append(
      title,
      element(
        "p",
        (detail.baselineConflict ? "当前主档 · " : "") +
          targetLabel(revision.target.id, current),
        "muted",
      ),
    );
    if (
      detail.baselineConflict &&
      [
        "draft",
        "approved",
        "rejected",
        "handed_off",
        "withdrawal_requested",
      ].includes(revision.status)
    )
      workspace.append(
        element(
          "p",
          ["handed_off", "withdrawal_requested"].includes(revision.status)
            ? "当前公开基线已变化。本候选不能覆盖变化后的资料，请等待维护结果或申请撤回。"
            : "当前公开基线已变化。以下为保存时的差异；交付前须重新载入基线、核对并审核。",
          "editorial-warning",
        ),
      );
    workspace.append(
      element("h4", "公开内容预览"),
      diffTable(detail.diff, "保存时的公开资料"),
      element("h4", "公开修订依据"),
      element("p", revision.rationale),
    );
    for (const evidence of revision.evidence) {
      const section = element("section", "", "editorial-evidence");
      section.append(
        link(evidence.label, evidence.url, true),
        element("p", evidence.url),
        element(
          "p",
          `${sourceKinds[evidence.kind]} · ${evidence.publisher} · 归档观察时间 ${evidence.observedAt}`,
          "muted",
        ),
        element("p", "以下摘录与归档编号仅供编辑核实"),
        element("blockquote", evidence.excerpt),
        element(
          "p",
          `支持：${evidence.supports.map((name) => editorialFieldLabels[name]).join("、")}`,
        ),
      );
      section.append(
        element(
          "p",
          evidence.captureId
            ? "待比对维护归档 " +
                evidence.captureId +
                "，交付后仍须逐项核对原文。"
            : "待核验：来源尚未进入受信维护归档，暂不具备交付条件。",
          "muted",
        ),
      );
      workspace.append(section);
    }
    if (detail.linkedReview) {
      workspace.append(element("h4", "相关字段的待核异议"));
      const event = current.events.find(
        (item) => item.id === revision.target.id,
      );
      for (const row of detail.linkedReview.conflicts) {
        const section = element("section", "", "editorial-evidence");
        section.append(
          element("strong", editorialFieldLabels[row.field]),
          element(
            "p",
            Object.hasOwn(revision.patch, row.field)
              ? "拟采用 " +
                  display(revision.patch[row.field] ?? null, row.field)
              : "本次未修改，当前为 " +
                  display(event?.[row.field] ?? null, row.field),
          ),
          element("p", "另有建议 " + display(row.details, row.field)),
          element("p", "投稿编号 " + row.id, "muted"),
        );
        for (const reason of row.reasons) section.append(element("p", reason));
        if (publicSource(row.source))
          section.append(link("查看异议原文", row.source, true));
        workspace.append(section);
      }
    }
    if (detail.reviewIssue)
      workspace.append(
        element(
          "p",
          detail.reviewIssue +
            (revision.status === "handed_off"
              ? "。请申请撤回，核对后另建修订。"
              : "。"),
          "editorial-warning",
        ),
      );
    const details = element("details");
    details.append(element("summary", "追踪编号与操作记录"));
    details.append(
      element(
        "p",
        `投稿：${revision.feedbackId} · 活动：${revision.target.id}`,
      ),
      element("p", `修订：${revision.id}`),
      element("p", `基线：${revision.baselineSha256}`),
    );
    if (revision.candidateSha256)
      details.append(element("p", `候选：${revision.candidateSha256}`));
    const history = element("ol");
    const labels: Record<string, string> = {
      create: "新建修订",
      edit: "编辑并重新待审",
      review: "审核",
      handoff: "交付候选",
      withdraw: "申请撤回",
      "receipt:applied": "维护应用完成",
      "receipt:rejected": "维护未应用",
      "receipt:withdrawn": "维护确认撤回",
    };
    for (const item of revision.history)
      history.append(
        element(
          "li",
          `${time(item.at)} · ${item.actor} · ${labels[item.action] ?? item.action}${item.note ? `：${item.note}` : ""}`,
        ),
      );
    details.append(history);
    workspace.append(details);
    if (revision.receipt) {
      const receipt = revision.receipt;
      const box = element("section", "", "editorial-receipt");
      box.append(
        element("h4", "维护结果"),
        element("p", receipt.message),
        element(
          "p",
          `运行：${receipt.runId} · 完成于 ${time(receipt.completedAt)}`,
        ),
      );
      if (receipt.publicationId)
        box.append(
          element("p", `发行：${receipt.publicationId}`),
          element("p", `完整快照：${receipt.snapshotManifestSha256}`),
        );
      if (receipt.status === "applied")
        box.append(
          element(
            "p",
            "该结果由维护流程回执确认。本地快照不表示服务器已上线。已应用内容需要另建修订。",
            "muted",
          ),
        );
      workspace.append(box);
    }
    const note = element("textarea");
    note.value = retainedNote;
    note.maxLength = 2000;
    note.placeholder = "核对结果、未采纳原因或撤回原因（内部保存）";
    const feedbackStatus = statusNode();
    const buttons = element("div", "", "toolbar");
    let requestKey = "";
    let requestPayload = "";
    async function mutate(
      action: string,
      body: Record<string, unknown>,
    ): Promise<void> {
      if (pending) return;
      const payload = JSON.stringify({ action, body });
      if (payload !== requestPayload) {
        requestKey = crypto.randomUUID();
        requestPayload = payload;
      }
      pending = true;
      const disabled = new Map(
        [...buttons.querySelectorAll("button")].map((control) => [
          control,
          control.disabled,
        ]),
      );
      for (const control of buttons.querySelectorAll("button"))
        control.disabled = true;
      note.disabled = true;
      feedbackStatus.textContent = "正在保存…";
      try {
        await api<EditorialRevision>(
          `editorial/${revision.id}/${action}`,
          "POST",
          { ...body, expectedVersion: revision.version, requestId: requestKey },
        );
        if (root.isConnected) {
          await open(revision.id);
          await refreshList();
        }
      } catch (error) {
        feedbackStatus.textContent = `${error instanceof Error ? error.message : "保存失败"}；输入仍保留。`;
      } finally {
        pending = false;
        note.disabled = false;
        for (const [control, wasDisabled] of disabled)
          control.disabled = wasDisabled;
      }
    }
    if (["draft", "approved", "rejected"].includes(revision.status)) {
      buttons.append(
        button("编辑修订 / 重载基线", () =>
          guarded(() => {
            const generation = ++detailGeneration;
            void api<EditorialBaseline>("editorial/baseline")
              .then((fresh) => {
                if (generation === detailGeneration)
                  drawEditor(
                    fresh,
                    revisionForReload(detail, fresh),
                    undefined,
                    detail.correctionField,
                  );
              })
              .catch((error: unknown) => {
                feedbackStatus.textContent =
                  error instanceof Error ? error.message : "基线读取失败";
              });
          }),
        ),
      );
    }
    if (["draft", "rejected"].includes(revision.status)) {
      const privacy = input();
      privacy.type = "checkbox";
      const confirmation = field(
        "已核对公开字段、修订依据和来源，确认无私人联系方式或证件信息",
        privacy,
      );
      confirmation.classList.add("review-confirm");
      workspace.append(confirmation);
      const linked = input();
      linked.type = "checkbox";
      if (detail.linkedReview) {
        const confirmLinked = field(
          "已逐项核对关联字段异议和原文，确认本次修订依据",
          linked,
        );
        confirmLinked.classList.add("review-confirm");
        workspace.append(confirmLinked);
      }
      const approve = button("核验通过", () => {
        void mutate("review", {
          decision: "approve",
          note: note.value,
          linkedToken: detail.linkedReview?.token,
        });
      });
      approve.disabled = true;
      const updateApproval = () => {
        approve.disabled =
          !privacy.checked ||
          (!!detail.linkedReview && !linked.checked) ||
          !!detail.reviewIssue ||
          detail.baselineConflict ||
          revision.evidence.some((item) => !item.captureId);
      };
      privacy.addEventListener("change", updateApproval);
      linked.addEventListener("change", updateApproval);
      buttons.append(
        approve,
        button("不予采纳", () => {
          void mutate("review", { decision: "reject", note: note.value });
        }),
      );
    }
    if (revision.status === "approved") {
      const handoff = button("交付维护候选", () => {
        void mutate("handoff", {});
      });
      handoff.disabled = detail.baselineConflict || !!detail.reviewIssue;
      handoff.className = "primary";
      buttons.append(handoff);
    }
    if (
      revision.status === "handed_off" &&
      revision.candidate &&
      !detail.reviewIssue &&
      !detail.baselineConflict
    ) {
      workspace.append(
        element(
          "p",
          "候选等待维护流程读取、核验和生成完整快照。此步骤不会修改公开站点。",
          "editorial-warning",
        ),
      );
      // 详情可能已打开很久。下载前重读同一审核依据，不能从旧页面直接导出失效候选。
      let downloading = false;
      const download = button("下载受限候选", () => {
        if (downloading || pending) return;
        downloading = true;
        void readDetail(revision.id)
          .then(({ detail: fresh, current }) => {
            if (!download.isConnected || pending) return;
            if (
              fresh.baselineConflict ||
              fresh.reviewIssue ||
              fresh.revision.status !== "handed_off" ||
              !fresh.revision.candidate ||
              fresh.revision.candidateSha256 !== revision.candidateSha256
            ) {
              drawDetail(fresh, current, note.value);
              return;
            }
            const url = URL.createObjectURL(
              new Blob(
                [JSON.stringify(fresh.revision.candidate, null, 2) + "\n"],
                {
                  type: "application/json",
                },
              ),
            );
            const anchor = element("a");
            anchor.href = url;
            anchor.download = `editorial-${revision.id}.json`;
            anchor.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          })
          .catch((error: unknown) => {
            feedbackStatus.textContent =
              error instanceof Error ? error.message : "候选暂时无法核对";
          })
          .finally(() => {
            downloading = false;
          });
      });
      buttons.append(download);
    }
    if (
      ["draft", "approved", "rejected", "handed_off"].includes(revision.status)
    )
      buttons.append(
        button(
          revision.status === "handed_off" ? "申请撤回候选" : "撤回修订",
          () => {
            void mutate("withdraw", { note: note.value });
          },
        ),
      );
    if (revision.status === "withdrawal_requested")
      workspace.append(
        element(
          "p",
          "已请求撤回，等待维护确认。若已进入应用提交阶段，以实际维护回执为准。",
          "editorial-warning",
        ),
      );
    if (buttons.childElementCount)
      workspace.append(field("内部处理说明", note), buttons, feedbackStatus);
    title.focus();
  }
  function drawEditor(
    current: EditorialBaseline,
    revision?: EditorialRevision,
    origin?: Feedback,
    correctionField = origin?.correction?.field,
    selectedId?: string,
    drafts = new Map<string, () => void>(),
  ): void {
    ++detailGeneration;
    syncBaseline(current);
    if (list.querySelector(".empty-state")) list.hidden = true;
    workspace.replaceChildren();
    const title = element(
      "h3",
      revision
        ? "编辑活动修订"
        : origin
          ? "从投稿整理活动修订"
          : "新建活动修订",
    );
    title.tabIndex = -1;
    const form = element("form", "", "editor-form");
    const feedbackId = input(revision?.feedbackId ?? origin?.id ?? "", 24);
    feedbackId.required = true;
    const proposed = origin?.correction;
    feedbackId.readOnly = Boolean(revision || proposed);
    const eventSelect = element("select");
    eventSelect.required = true;
    const placeholder = element("option", "请选择需修订的活动");
    placeholder.value = "";
    eventSelect.append(placeholder);
    for (const event of current.events) {
      const option = element("option", sessionLabel(event));
      option.value = event.id;
      eventSelect.append(option);
    }
    let boundId =
      revision?.target.id ??
      selectedId ??
      origin?.correction?.id ??
      (origin ? ordinaryEventTarget(origin, current.events) : undefined) ??
      "";
    eventSelect.value = boundId;
    const locked = Boolean(revision || proposed);
    eventSelect.disabled = locked;
    const selected = element("p", "", "muted");
    const switching = element("div", "", "editorial-warning");
    switching.hidden = true;
    let edited = !!origin;
    const markEdited = (event: Event) => {
      if (event.target !== eventSelect) edited = true;
    };
    form.addEventListener("input", markEdited);
    form.addEventListener("change", markEdited);
    const patchHost = element("div", "", "editorial-patch-fields");
    const preview = element("div");
    const retainNotes = input();
    retainNotes.type = "checkbox";
    const notesCheck = field(
      "已核对原说明中的楼层、分厅和路线等信息，确认改场后仍适用。请在对应证据中勾选“公开说明”",
      retainNotes,
    );
    notesCheck.hidden = true;
    const controls = new Map<
      EditorialField,
      {
        enabled: HTMLInputElement;
        value: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        unknown: HTMLInputElement;
      }
    >();
    function patch(): EditorialPatch {
      const result: EditorialPatch = {};
      for (const [name, control] of controls)
        if (control.enabled.checked)
          result[name] = control.unknown.checked
            ? null
            : control.value.value.trim();
      return result;
    }
    function updatePreview(): void {
      const event = current.events.find((item) => item.id === boundId);
      const changes = patch();
      notesCheck.hidden =
        !event ||
        !locationNotesReview(event, changes) ||
        (Object.hasOwn(changes, "notes") && changes.notes !== event.notes);
      retainNotes.required = !notesCheck.hidden;
      retainNotes.checked = false;
      preview.replaceChildren(element("h4", "差异预览"));
      if (event)
        preview.append(
          diffTable(
            editorialFields
              .filter((name) => Object.hasOwn(changes, name))
              .map((name) => ({
                field: name,
                before: event[name],
                after: changes[name]!,
              })),
          ),
        );
    }
    function drawFields(): void {
      controls.clear();
      patchHost.replaceChildren();
      const event = current.events.find((item) => item.id === boundId);
      selected.textContent = event ? sessionLabel(event) : "";
      if (!event) {
        preview.replaceChildren();
        return;
      }
      for (const name of editorialFields) {
        const clearNotes =
          name === "notes" &&
          canClearLocationNotes(correctionField, event.notes);
        const linked =
          clearNotes || linkedLocationFields(correctionField).includes(name);
        const needsCheck = !clearNotes && linked && event[name] !== null;
        const group = element("fieldset", "", "editorial-patch-field");
        const enabled = input();
        enabled.type = "checkbox";
        enabled.checked = Boolean(
          (revision && Object.hasOwn(revision.patch, name)) ||
          correctionField === name ||
          needsCheck,
        );
        if (correctionField) enabled.disabled = !linked || needsCheck;
        const toggle = field(
          clearNotes
            ? "清空旧场馆说明（须勾选公开说明的证据）"
            : `修订${editorialFieldLabels[name]}`,
          enabled,
        );
        toggle.classList.add("editorial-toggle");
        const raw =
          revision && Object.hasOwn(revision.patch, name)
            ? revision.patch[name]!
            : proposed?.field === name &&
                origin &&
                !sensitiveContact(origin.details) &&
                !executable(origin.details)
              ? origin.details
              : linked
                ? null
                : event[name];
        let value: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        if (name === "status") {
          value = element("select");
          for (const [key, label] of [
            ["scheduled", "计划举行"],
            ["unconfirmed", "尚未核实"],
            ["cancelled", "已取消"],
            ["postponed", "已延期"],
          ]) {
            const option = element("option", label);
            option.value = key;
            value.append(option);
          }
        } else if (name === "notes") {
          value = element("textarea");
          value.maxLength = 2000;
          value.readOnly = clearNotes;
        } else {
          value = input();
          if (name === "date") value.type = "date";
          if (["opensAt", "startsAt", "endsAt"].includes(name))
            value.type = "time";
        }
        value.value = raw ?? "";
        const unknown = input();
        unknown.type = "checkbox";
        unknown.checked = raw === null;
        const nullable = !["title", "date", "status", "notes"].includes(name);
        if (!nullable) unknown.checked = false;
        const unknownLabel = field("尚未公布 / 未知", unknown);
        unknownLabel.classList.add("editorial-toggle");
        unknownLabel.hidden = !nullable;
        const valueField = field(editorialFieldLabels[name], value);
        const currentValue = element(
          "small",
          `当前：${display(event[name], name)}`,
        );
        const update = (): void => {
          value.disabled = !enabled.checked || unknown.checked;
          unknown.disabled = !enabled.checked;
          valueField.hidden = !enabled.checked;
          unknownLabel.hidden = !enabled.checked || !nullable;
          currentValue.hidden = enabled.checked;
          updatePreview();
        };
        controls.set(name, { enabled, value, unknown });
        enabled.addEventListener("change", update);
        unknown.addEventListener("change", update);
        value.addEventListener("input", updatePreview);
        group.append(toggle, currentValue, valueField, unknownLabel);
        patchHost.append(group);
        update();
      }
      updatePreview();
    }
    drawFields();
    const evidenceHost = element("div", "", "editorial-evidence-fields");
    const evidenceReaders: (() => EditorialEvidence)[] = [];
    function addEvidence(initial?: EditorialEvidence): void {
      if (evidenceReaders.length >= 12) return;
      const section = element("fieldset", "", "editorial-evidence");
      section.append(
        element("legend", `公开证据 ${evidenceReaders.length + 1}`),
      );
      const url = input(
        initial?.url ??
          (origin && evidenceReaders.length === 0 && publicSource(origin.source)
            ? origin.source
            : ""),
        800,
      );
      url.type = "url";
      url.required = true;
      const label = input(initial?.label ?? "", 160);
      label.required = true;
      const publisher = input(initial?.publisher ?? "", 160);
      publisher.required = true;
      const kind = element("select");
      kind.required = true;
      for (const [value, text] of [
        ["", "核对原文后选择来源类型"],
        ...Object.entries(sourceKinds),
      ]) {
        const option = element("option", text);
        option.value = value;
        kind.append(option);
      }
      kind.value = initial?.kind ?? "";
      // 收件箱里的人工核对时间与原文归档的抓取时间属于两次不同的操作。
      const observed = input(initial?.observedAt ?? "", 32);
      observed.placeholder = "如 2026-09-19T09:00:00+08:00";
      observed.required = true;
      const excerpt = element("textarea");
      excerpt.value = initial?.excerpt ?? "";
      excerpt.maxLength = 3000;
      excerpt.required = true;
      const supports = element("div", "", "editorial-supports");
      const supported = new Map<EditorialField, HTMLInputElement>();
      for (const name of editorialFields) {
        const choice = input();
        choice.type = "checkbox";
        choice.checked =
          initial?.supports.includes(name) ?? proposed?.field === name;
        supported.set(name, choice);
        const item = field(editorialFieldLabels[name], choice);
        item.classList.add("editorial-toggle");
        supports.append(item);
      }
      const capture = input(initial?.captureId ?? "", 180);
      capture.placeholder = "维护归档后填写；未归档可先保存待核验";
      const archive = element("details");
      archive.append(
        element("summary", "维护归档关联（尚未归档可留空）"),
        field("维护证据编号", capture),
        element(
          "p",
          "来源网页和摘录是核对入口。只有维护侧已有受信原文归档，才能通过审核交付；填写编号本身不等于验证通过。",
          "muted",
        ),
      );
      section.append(
        field("来源标题", label),
        field("公开来源链接", url),
        field("发布者", publisher),
        field("来源类型", kind),
        field("归档观察时间（含时区）", observed),
        element(
          "small",
          "照录归档的 capturedAt，提交时自动换算为 UTC。请勿填入收件箱核对时间。",
        ),
        field("支持修订的原文摘录", excerpt),
        element("p", "这段证据支持哪些修订字段："),
        supports,
        archive,
      );
      const reader = (): EditorialEvidence => ({
        captureId: capture.value.trim(),
        url: url.value.trim(),
        label: label.value.trim(),
        publisher: publisher.value.trim(),
        kind: kind.value as EditorialEvidence["kind"],
        observedAt: observed.value.trim(),
        excerpt: excerpt.value.trim(),
        supports: [...supported]
          .filter(([, choice]) => choice.checked)
          .map(([name]) => name),
      });
      evidenceReaders.push(reader);
      section.append(
        button("移除此证据", () => {
          const index = evidenceReaders.indexOf(reader);
          if (index >= 0) evidenceReaders.splice(index, 1);
          section.remove();
        }),
      );
      evidenceHost.append(section);
    }
    if (revision) revision.evidence.forEach(addEvidence);
    else addEvidence();
    const rationale = element("textarea");
    rationale.maxLength = 2000;
    rationale.minLength = 11;
    rationale.required = true;
    rationale.value = revision?.rationale ?? "";
    rationale.placeholder = "说明核对过程、为何修改这些字段（至少 11 个字符）";
    const save = element("button", "保存修订并待审核", "primary");
    save.type = "submit";
    const result = statusNode();
    let requestKey = crypto.randomUUID();
    let lastBody = "";
    form.append(
      field("关联投稿编号", feedbackId),
      field("目标活动", eventSelect),
      selected,
      switching,
      element(
        "p",
        "只勾选需修改的字段。未知值明确标注，不依据来源缺席推断取消。",
        "muted",
      ),
      element(
        "p",
        "改场须清空旧地址或填入已核实的新地址，并核对旧场馆说明。跨城还须重核省份和场馆，同名场馆须有同一份原文同时支持新城市和场馆。",
        "muted",
      ),
      patchHost,
      preview,
      notesCheck,
      element("h4", "证据与核对依据"),
      element(
        "p",
        "投稿链接仅供查找。请独立核实发布者与原文，移除私人联系方式、证件信息和登录参数。",
        "muted",
      ),
      evidenceHost,
      button("添加另一条证据", () => addEvidence()),
      field("公开修订依据", rationale),
      element(
        "small",
        "整份修订含全部证据，按 UTF-8 编码最多 " + requestByteLimit + " 字节。",
      ),
      save,
      result,
    );
    eventSelect.addEventListener("change", () => {
      const next = eventSelect.value;
      eventSelect.value = boundId;
      if (locked || pending || !switching.hidden || !next || next === boundId)
        return;
      // 首次选定前没有其他场次。其后每份草稿保留整张原表单，连未填完的证据也不会跨场复用。
      if (!boundId || (!edited && !drafts.has(next))) {
        eventSelect.value = boundId = next;
        drawFields();
        return;
      }
      const resume = drafts.get(next);
      const cancel = () => {
        switching.hidden = true;
        switching.replaceChildren();
        eventSelect.disabled = false;
        save.disabled = false;
        eventSelect.focus();
      };
      const change = () => {
        cancel();
        if (edited)
          drafts.set(boundId, () => {
            ++detailGeneration;
            workspace.replaceChildren(title, form);
            title.focus();
          });
        if (resume) {
          drafts.delete(next);
          resume();
        } else
          drawEditor(current, undefined, undefined, undefined, next, drafts);
      };
      if (!edited) {
        change();
        return;
      }
      switching.hidden = false;
      eventSelect.disabled = true;
      save.disabled = true;
      const stay = button("继续编辑原场次", cancel);
      switching.replaceChildren(
        element("p", "将切换到 " + targetLabel(next, current)),
        element(
          "p",
          "原场次输入仅暂存于本次编辑中，切回即可继续。保存或离开编辑页后暂存内容会清除。",
        ),
        stay,
        button(resume ? "暂存并恢复目标场次" : "暂存并切换到空白表单", change),
      );
      stay.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (
        pending ||
        !switching.hidden ||
        (!notesCheck.hidden && !retainNotes.checked) ||
        !boundId ||
        boundId !== eventSelect.value
      )
        return;
      const data: EditorialInput = {
        feedbackId: feedbackId.value.trim(),
        target: { kind: "event", id: boundId },
        baselineSha256: current.baselineSha256,
        patch: patch(),
        evidence: evidenceReaders.map((read) => read()),
        rationale: rationale.value.trim(),
      };
      if (!notesCheck.hidden && retainNotes.checked) {
        const original = current.events.find((item) => item.id === boundId);
        if (!original?.notes || !locationNotesReview(original, data.patch))
          return;
        if (!data.evidence.some((row) => row.supports.includes("notes"))) {
          result.textContent =
            "保留旧说明前，请在能核实楼层、分厅和路线等信息的证据中勾选“公开说明”。";
          return;
        }
        data.patch.notes = original.notes;
      }
      for (const [index, row] of data.evidence.entries()) {
        const observedAt = utcObservation(row.observedAt);
        if (!observedAt) {
          result.textContent =
            "第 " +
            (index + 1) +
            " 份证据的归档观察时间无效，请核对日期、时区和毫秒位数。输入仍保留。";
          return;
        }
        row.observedAt = observedAt;
      }
      const body = JSON.stringify(data);
      if (body !== lastBody) {
        requestKey = crypto.randomUUID();
        lastBody = body;
      }
      const request = {
        requestId: requestKey,
        expectedVersion: revision?.version ?? 0,
        input: data,
      };
      // 与管理 API 序列化同一个完整请求，计入编号、版本、转义字符及多字节正文。
      const bytes = new TextEncoder().encode(
        JSON.stringify(request),
      ).byteLength;
      if (bytes > requestByteLimit) {
        result.textContent =
          "本次提交共 " +
          bytes +
          " 字节，超过 UTF-8 上限 " +
          requestByteLimit +
          " 字节。请精简摘录或说明后重试，输入仍保留。";
        return;
      }
      pending = true;
      form.inert = true;
      form.setAttribute("aria-busy", "true");
      result.textContent = "正在校验并加密保存…";
      void api<EditorialRevision>(
        revision ? `editorial/${revision.id}` : "editorial",
        revision ? "PATCH" : "POST",
        request,
      )
        .then(async (saved) => {
          if (root.isConnected) {
            await open(saved.id);
            await refreshList(1);
          }
        })
        .catch((error: unknown) => {
          result.textContent = `${error instanceof Error ? error.message : "保存失败"}；输入仍保留。`;
        })
        .finally(() => {
          pending = false;
          form.inert = false;
          form.setAttribute("aria-busy", "false");
        });
    });
    workspace.append(title, form);
    title.focus();
  }
  actions.append(
    button("新建活动修订", () =>
      guarded(() => {
        const generation = ++detailGeneration;
        void api<EditorialBaseline>("editorial/baseline")
          .then((fresh) => {
            if (generation === detailGeneration) drawEditor(fresh);
          })
          .catch((error: unknown) => {
            listStatus.textContent =
              error instanceof Error ? error.message : "基线读取失败";
          });
      }),
    ),
    button("刷新维护结果", () =>
      guarded(() => {
        ++detailGeneration;
        workspace.replaceChildren();
        void refreshList(activePage, true);
      }),
    ),
  );
  drawList(page);
  root.append(actions, listStatus, list, pager, workspace);
  if (feedback) {
    if (!feedback.correction && !ordinaryEventTarget(feedback, baseline.events))
      workspace.append(
        element(
          "p",
          "无法把此反馈对应到唯一活动。请使用未退回的活动补充、资料投稿、资料纠错或过时资料，并核对活动编号、页面链接或名称。",
          "editorial-warning",
        ),
      );
    else drawEditor(baseline, undefined, feedback);
  }
  return root;
}
