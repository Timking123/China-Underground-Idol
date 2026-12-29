import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("../app.js", import.meta.url), "utf8");
const source = { window: {} };
vm.runInNewContext(
  await readFile(new URL("../data.js", import.meta.url), "utf8"),
  source,
);
const { groups, world } = source.window.IDOL_MAP_DATA;
const group = groups.find(({ id }) => id === "g001");

// 同一事件允许多个监听器，避免漏掉缩略图失败时同时执行两次回退的回归。
function element() {
  const handlers = new Map();
  return {
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, listener) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(listener);
    },
    emit(type, props = {}) {
      const event = { type, target: this, stopPropagation() {}, ...props };
      for (const listener of handlers.get(type) || []) listener(event);
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    setAttribute(name, value) {
      this[name] = value;
    },
    getAttribute(name) {
      return this[name];
    },
    removeAttribute(name) {
      delete this[name];
    },
    closest() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 800, height: 400 };
    },
  };
}

function setup({
  compact = false,
  preview = "thumb.webp",
  detail320 = false,
  reduced = true,
  records = [group],
} = {}) {
  const captures = new Set();
  const frames = new Map();
  const timers = new Map();
  const selected = [];
  let id = 0;
  const schedule = (queue) => (callback) => {
    queue.set(++id, callback);
    return id;
  };
  const flush = (queue) => {
    for (const [key, callback] of queue) {
      queue.delete(key);
      callback();
    }
  };
  const window = Object.assign(element(), {
    IDOL_MAP_DATA: { groups: records, world, detail320 },
    IDOL_SITE: { mapThumbnail: () => preview },
    // 此组用例只模拟离线原图交互，线上名录请求由 mapCatalogSearch 独立验证。
    location: { protocol: "file:" },
    matchMedia: (query) => ({
      ...element(),
      matches: query.includes("reduce") ? reduced : compact,
    }),
    selected,
    setTimeout: schedule(timers),
    clearTimeout: (key) => timers.delete(key),
  });
  const document = Object.assign(element(), {
    querySelector: element,
    createElement: element,
  });
  // 沿用 styleMap 的入口截断方式，跑真实交互绑定和搜索，只替换详情页绘制。
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      `
    selectGroup = (id) => window.selected.push(id);
    bindInteractions();
    fitWorld(false);
    window.map = { state, elements, nodeElements, focusGroup, revealKeyboardTarget, formatRegionSlot, loadPreview, clearPreview };
    return;`,
    ),
    {
      window,
      document,
      URLSearchParams,
      performance: { now: () => 0 },
      requestAnimationFrame: schedule(frames),
      cancelAnimationFrame: (key) => frames.delete(key),
      setTimeout: schedule(timers),
      clearTimeout: (key) => timers.delete(key),
      DOMPoint: class {
        constructor(x, y) {
          this.x = x;
          this.y = y;
        }
        matrixTransform(transform) {
          return transform(this);
        }
      },
    },
  );
  const { elements } = window.map;
  const { svg } = elements;
  Object.assign(svg, {
    setPointerCapture: (key) => captures.add(key),
    hasPointerCapture: (key) => captures.has(key),
    releasePointerCapture: (key) => captures.delete(key),
    getScreenCTM() {
      const [left, top, width, height] = svg.viewBox.split(" ").map(Number);
      return {
        inverse:
          () =>
          ({ x, y }) => ({
            x: left + (width * x) / 800,
            y: top + (height * y) / 400,
          }),
      };
    },
  });
  const node = { dataset: { id: group.id } };
  const child = {
    closest: (selector) => (selector === ".idol-node" ? node : null),
  };
  function touch(type, pointerId, clientX) {
    svg.emit(type, {
      target: child,
      pointerId,
      clientX,
      clientY: 200,
      button: 0,
      pointerType: "touch",
    });
    if (type !== "pointerdown" && type !== "pointermove")
      captures.delete(pointerId);
  }
  function wheel(deltaY, clientX, ctrlKey = false) {
    let prevented = false;
    svg.emit("wheel", {
      deltaY,
      clientX,
      clientY: 200,
      ctrlKey,
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  }
  return {
    ...window.map,
    window,
    document,
    selected,
    svg,
    child,
    touch,
    wheel,
    captures,
    frames,
    timers,
    flush,
  };
}

function mountOverview(mode) {
  const nodes = new Set();
  const reads = [];
  const views = [];
  const layer = {
    append(node) {
      if ("firstChild" in node)
        node.children.forEach((item) => nodes.add(item));
      else nodes.add(node);
    },
  };
  const svg = {
    ...element(),
    getBoundingClientRect() {
      reads.push(nodes.size);
      return { width: 800, height: 400 };
    },
    setAttribute(key, value) {
      if (key === "viewBox") views.push(value);
    },
  };
  let focused = false;
  const fixed = {
    "#idol-map": svg,
    "#node-layer": layer,
    "#zoom-in": element(),
    "#map-loading-help": { contains: () => true, remove() {} },
    "#map-heading": { focus: () => (focused = true) },
  };
  const document = {
    ...element(),
    querySelector: (key) => fixed[key] ?? element(),
    createElement: element,
    createElementNS: element,
    createDocumentFragment: () => ({
      ...element(),
      get firstChild() {
        return this.children[0];
      },
    }),
  };
  const records = groups.slice(0, 3);
  const window = {
    ...element(),
    IDOL_MAP_DATA: { ...source.window.IDOL_MAP_DATA, groups: records },
    IDOL_SITE: {
      parseGroupLink: (search) =>
        search ? { state: "valid", groupId: records[0].id } : { state: "none" },
    },
    location: { search: `?group=${records[0].id}`, hash: "" },
    matchMedia: () => ({ ...element(), matches: true }),
  };
  const parent = {};
  svg.parentElement = parent;
  let report;
  let disconnected = false;
  if (mode !== "fallback")
    window.ResizeObserver = class {
      constructor(callback) {
        if (mode === "constructor-error") throw new Error("不支持构造");
        report = (width, height) =>
          callback([{ contentRect: { width, height } }]);
      }
      observe(frame) {
        if (mode === "observe-error" || mode === "both-error")
          throw new Error("不支持订阅");
        assert.equal(frame, parent);
      }
      disconnect() {
        disconnected = true;
        if (mode === "disconnect-error" || mode === "both-error")
          throw new Error("清理失败");
      }
    };
  const frames = [];
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      "  selectGroup = () => {}; configureWorld();",
    ),
    {
      window,
      document,
      URLSearchParams,
      requestAnimationFrame: (fn) => frames.push(fn),
    },
  );
  assert.deepEqual(
    reads,
    ["fallback", "constructor-error", "observe-error", "both-error"].includes(
      mode,
    )
      ? [records.length]
      : [],
  );
  assert.deepEqual(
    [...nodes].map((node) => node["data-id"]),
    Array.from(records, (g) => g.id),
  );
  assert.equal(focused, true);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(views, ["-120 -100 6440 2860"]);
  report?.(0, 0);
  assert.equal(disconnected, mode === "observe-error" || mode === "both-error");
  if (mode === "observed" || mode === "disconnect-error") {
    report(800, 400);
    assert.equal(disconnected, true);
    assert.deepEqual(reads, []);
    assert.equal(views.length, 1);
  }
  fixed["#zoom-in"].emit("click");
  assert.deepEqual(
    reads,
    mode === "observed" || mode === "disconnect-error" ? [] : [records.length],
  );
  const zoomed = views.at(-1);
  assert.equal(views.length, 2);
  assert.equal(Number(zoomed.split(" ")[2]), 6440 * 0.72);
  assert.equal(Number(zoomed.split(" ")[3]), 3220 * 0.72);
  if (mode === "early") {
    report(500, 500);
    assert.equal(disconnected, true);
    assert.equal(views.at(-1), zoomed);
  }
  window.location.hash = "#map-heading";
  window.emit("popstate");
  assert.equal(views.at(-1), zoomed);
  window.location.search = "";
  window.emit("popstate");
  assert.equal(views.at(-1), "-120 -280 6440 3220");
  return zoomed;
}

function mountLinkedMap() {
  const nodes = new Map();
  const get = (key) => {
    if (key === "#map-loading-help") return null;
    if (!nodes.has(key)) nodes.set(key, { ...element(), style: {}, value: "" });
    return nodes.get(key);
  };
  const records = [
    {
      id: "g001",
      name: "甲",
      isActive: true,
      regionPlacement: { province: "甲地" },
    },
    {
      id: "g002",
      name: "乙",
      isActive: false,
      regionPlacement: { province: "乙地" },
    },
  ];
  const window = {
    ...element(),
    IDOL_MAP_DATA: { groups: records, world },
    IDOL_SITE: {
      parseGroupLink(search) {
        if (!search) return { state: "none" };
        const record = records.find(({ id }) => search === `?group=${id}`);
        return record
          ? { state: "valid", groupId: record.id }
          : { state: "invalid" };
      },
      renderGroupEvents() {},
    },
    location: { search: "?group=g002", hash: "" },
    matchMedia: () => ({ ...element(), matches: false }),
  };
  const document = { ...element(), querySelector: get, createElement: element };
  const frames = [];
  // 仅替换与定位无关的绘图和详情内容，保留真实筛选、换团、重置和历史监听。
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      `
      configureWorld();
      renderNodes = () => data.groups.forEach(group => nodeElements.set(group.id, document.createElement("g")));
      renderBands = renderAxes = renderRegionTree = renderRegionChips = focusGroup = () => {};
      updateDetails = group => elements.detailName.textContent = group.name;
      resetDetailFields = () => elements.detailName.textContent = "";
      window.map = { state, elements, applyFilters, regionKey };
    `,
    ),
    {
      window,
      document,
      URLSearchParams,
      requestAnimationFrame: (fn) => frames.push(fn),
    },
  );
  for (const frame of frames) frame();
  const navigate = (search, hash = "") => {
    Object.assign(window.location, { search, hash });
    window.emit("popstate");
  };
  return { navigate, records, get, ...window.map };
}

test("风格图深链定位跟随筛选与换团，重置和历史返回不残留失效提示", () => {
  const { navigate, get, state, elements, applyFilters, regionKey } =
    mountLinkedMap();
  const status = get("#group-link-status");
  const reset = () => get("#reset-filters").emit("click");
  const select = (id) =>
    elements.svg.emit("click", {
      target: { closest: () => ({ dataset: { id } }) },
    });
  const target = "?group=g002";
  function located() {
    assert.equal(elements.detailName.textContent, "乙");
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /已定位 乙。.*全部 2 条档案/u);
  }
  function cleared() {
    assert.equal(status.hidden, true);
    assert.equal(status.textContent, "");
  }

  located();
  reset();
  assert.equal(elements.detailName.textContent, "甲");
  assert.equal(state.scope, "active");
  cleared();
  navigate(target, "#map-heading");
  assert.equal(state.scope, "active");
  cleared();
  navigate("");
  navigate(target);
  located();
  select("g002");
  located();
  state.selectedProvinces.add(regionKey("乙地"));
  applyFilters();
  assert.equal(state.visibleGroups.size, 1);
  assert.equal(status.textContent, "已定位 乙。");
  state.selectedProvinces.clear();
  applyFilters();
  located();
  select("g001");
  assert.equal(elements.detailName.textContent, "甲");
  cleared();
  select("g002");
  cleared();

  navigate("");
  navigate(target);
  state.selectedProvinces.add("不存在");
  applyFilters();
  assert.equal(state.selectedId, null);
  cleared();
  const invalid = "?group=g001&group=g002";
  navigate(invalid);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /团体链接无效/u);
  reset();
  elements.searchInput.value = "甲";
  elements.clearSearch.hidden = false;
  navigate(invalid, "#map-heading");
  assert.equal(elements.searchInput.value, "甲");
  assert.equal(elements.clearSearch.hidden, false);
  assert.match(status.textContent, /团体链接无效/u);
  navigate("");
  assert.equal(elements.searchInput.value, "");
  assert.equal(elements.clearSearch.hidden, true);
  cleared();
  navigate("?group=g001");
  assert.equal(status.textContent, "已定位 甲。");
  navigate(target);
  located();
});

test("风格图深链定位后键盘换团，锚点往返保留当前选择和搜索，查询往返重新定位", () => {
  const { records, get, state, elements, navigate } = mountLinkedMap();
  const status = get("#group-link-status");
  state.searchMatches = [records[0]];
  elements.searchInput.focus = () => {};
  for (const key of ["ArrowDown", "Enter"])
    elements.searchInput.emit("keydown", { key, preventDefault() {} });
  for (const hash of ["#map-heading", "", "#map-heading"]) {
    navigate("?group=g002", hash);
    assert.equal(elements.detailName.textContent, "甲");
    assert.equal(elements.searchInput.value, "甲");
    assert.equal(elements.clearSearch.hidden, false);
    assert.equal(state.scope, "all");
    assert.equal(status.hidden, true);
  }
  navigate("?group=g001", "#map-heading");
  assert.equal(elements.searchInput.value, "");
  assert.equal(elements.clearSearch.hidden, true);
  assert.equal(status.textContent, "已定位 甲。");
  assert.equal(state.scope, "active");
  navigate("?group=g002");
  assert.equal(elements.detailName.textContent, "乙");
  assert.match(status.textContent, /已定位 乙。.*全部 2 条档案/u);
  navigate("");
  assert.equal(state.scope, "active");
  assert.equal(status.hidden, true);
});

test("所有图位在首帧前挂齐，原生居中与实测宽高的首次缩放和历史返回一致", () => {
  const observed = mountOverview("observed");
  assert.equal(mountOverview("early"), observed);
  assert.equal(mountOverview("fallback"), observed);
  assert.equal(mountOverview("constructor-error"), observed);
  assert.equal(mountOverview("observe-error"), observed);
  assert.equal(mountOverview("both-error"), observed);
  assert.equal(mountOverview("disconnect-error"), observed);
});

test("定位中途转屏保持目标，方向键切至屏外团体后可见且保留缩放级别", () => {
  const {
    window,
    svg,
    state,
    frames,
    flush,
    timers,
    focusGroup,
    revealKeyboardTarget,
  } = setup({ reduced: false });
  svg.getBoundingClientRect = () => ({ width: 517, height: 600 });
  window.emit("resize");
  flush(timers);
  const goal = { x: 3500, y: 1400 };
  focusGroup(goal);
  assert.equal(frames.size, 1);
  svg.getBoundingClientRect = () => ({ width: 386, height: 193 });
  window.emit("resize");
  flush(timers);
  assert.equal(frames.size, 0);
  const { x, y, width, height } = state.view;
  assert.equal(x + width / 2, goal.x);
  assert.equal(y + height / 2, goal.y);
  assert.equal(width, height * 2);
  const near = { x: 3450, y: 1350 };
  revealKeyboardTarget(near);
  assert.equal(state.view.x, x);
  assert.equal(state.view.y, y);
  const edge = { id: "long", x: x + 70, y: 1400 };
  window.map.nodeElements.set("long", {
    querySelector: (selector) =>
      selector === ".node-name" ? { getComputedTextLength: () => 154 } : null,
  });
  revealKeyboardTarget(edge);
  assert.equal(state.view.x + width / 2, edge.x);
  assert.equal(state.view.width, width);
  const far = { x: 2500, y: 1000 };
  focusGroup(goal);
  revealKeyboardTarget(far);
  assert.equal(frames.size, 0);
  assert.equal(state.view.width, width);
  assert.equal(state.view.x + width / 2, far.x);
  assert.equal(state.view.y + height / 2, far.y);
});

test("空白按下后松手、失焦或取消未完成的全景复位，键盘仍能定位", () => {
  for (const end of ["pointerup", "blur", "pointercancel"]) {
    const {
      svg,
      elements,
      window,
      frames,
      state,
      focusGroup,
      revealKeyboardTarget,
    } = setup({ reduced: false });
    const frame = (elapsed) => {
      const [id, next] = frames.entries().next().value;
      frames.delete(id);
      next(elapsed);
    };
    focusGroup({ x: 4200, y: 1400 });
    frame(530);
    elements.zoomFit.emit("click");
    frame(42);
    const start = state.view.width;
    const point = {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 20,
      clientY: 20,
    };
    svg.emit("pointerdown", point);
    if (end === "blur") window.emit(end);
    else svg.emit(end, point);
    assert.equal(frames.size, 0);
    assert.equal(state.fitted, false);
    revealKeyboardTarget({ x: 560, y: 700 });
    assert.equal(state.view.width, start);
    assert.ok(state.view.x <= 560 && state.view.x + start >= 560);
  }
});

test("选中团体的首图和候选头像按清单提供多尺寸，失效有界回退且换组清空旧源", () => {
  const { window, loadPreview, clearPreview } = setup({ detail320: true });
  const prefix = "assets/media-optimized/0123456789abcdef0123-";
  const full = "assets/group-visuals/g001.webp";
  const image = element();
  let failed = 0;
  window.IDOL_SITE.detailPreview = () => prefix + "640.webp";
  loadPreview(image, full, () => failed++);
  assert.equal(
    image.srcset,
    prefix + "320.webp 320w, " + prefix + "640.webp 640w",
  );
  image.currentSrc = "file:///example/" + prefix + "320.webp";
  image.onerror();
  assert.equal(image.srcset, undefined);
  assert.equal(image.src, prefix + "640.webp");
  image.onerror();
  assert.equal(image.src, full);
  image.onerror();
  assert.equal(failed, 1);
  loadPreview(image, full, () => failed++, true);
  assert.equal(image.sizes, "64px");
  assert.match(image.srcset, /^thumb\.webp 96w,/u);
  clearPreview(image);
  for (const key of ["src", "srcset", "sizes"])
    assert.equal(image[key], undefined);
  const legacy = setup();
  legacy.window.IDOL_SITE.detailPreview = window.IDOL_SITE.detailPreview;
  legacy.loadPreview(image, full, () => failed++);
  assert.equal(image.srcset, undefined);
  assert.equal(image.src, prefix + "640.webp");
});

test("点按 SVG 子节点或根捕获回送的触摸 click 均只选一次，拖动不误选且不吞虚拟点击", () => {
  const {
    elements,
    svg,
    child,
    captures,
    state,
    selected,
    touch,
    timers,
    flush,
  } = setup();
  svg.emit("click", { target: child, detail: 1 });
  elements.mapTouch.emit("click");
  touch("pointerdown", 7, 200);
  assert.deepEqual([...captures], [7]);
  touch("pointermove", 7, 204);
  touch("pointerup", 7, 204);
  svg.emit("lostpointercapture", { pointerId: 7 });
  svg.emit("click", { pointerId: 7, detail: 1 });
  svg.emit("click", { pointerId: 7, detail: 1 });
  assert.deepEqual(selected, [group.id, group.id]);
  touch("pointerdown", 8, 200);
  touch("pointermove", 8, 210);
  touch("pointerup", 8, 210);
  svg.emit("click", { target: child, detail: 1 });
  assert.equal(selected.length, 2);
  assert.equal(state.dragMoved, true);
  svg.emit("click", { target: child, detail: 0 });
  flush(timers);
  assert.equal(state.dragMoved, false);
  svg.emit("click", { target: child, detail: 1 });
  assert.equal(selected.length, 4);
});

test("双指转单指、失焦、隐藏和捕获丢失都能收尾，不串到下一次点按", () => {
  const {
    elements,
    window,
    document,
    touch,
    state,
    captures,
    frames,
    selected,
    svg,
  } = setup();
  elements.mapTouch.emit("click");
  for (const reason of ["blur", "visibilitychange", "lostpointercapture"]) {
    touch("pointerdown", 1, 300);
    touch("pointerdown", 2, 500);
    touch("pointerdown", 3, 650);
    assert.deepEqual([...captures], [1, 2]);
    touch("pointercancel", 2, 500);
    touch("pointermove", 1, 330);
    assert.ok(state.drag);
    if (reason === "blur") window.emit(reason);
    else if (reason === "visibilitychange") {
      document.hidden = true;
      document.emit(reason);
      document.hidden = false;
    } else touch(reason, 1, 330);
    assert.equal(captures.size, 0);
    assert.equal(frames.size, 0);
    assert.equal(state.drag, null);
    assert.equal(state.dragMoved, false);
    svg.emit("click", { pointerId: 1, detail: 1 });
  }
  assert.deepEqual(selected, []);
});

test("同帧滚轮只绘制一次，保留各步锚点、限幅、反向缩放和窄屏滚页", () => {
  const batch = setup();
  const serial = setup();
  const original = batch.svg.viewBox;
  const steps = [
    [-240, 200],
    [-100, 600],
    [60, 400],
  ];
  for (const [dy, x] of steps) {
    assert.equal(batch.wheel(dy, x), true);
    serial.wheel(dy, x);
    serial.flush(serial.frames);
  }
  assert.equal(batch.frames.size, 1);
  assert.equal(batch.svg.viewBox, original);
  batch.flush(batch.frames);
  const values = (value) => value.split(" ").map(Number);
  const painted = values(batch.svg.viewBox);
  const expected = values(serial.svg.viewBox);
  // 不同帧的坐标逆变换会在浮点数最后几位产生舍入差异。
  painted.forEach((value, i) =>
    assert.ok(Math.abs(value - expected[i]) < 1e-8),
  );
  const [left, , start] = values(original);
  const w1 = start * Math.exp(-120 * 0.0018);
  const w2 = w1 * Math.exp(-100 * 0.0018);
  const x = left + (start - w1) / 4 + (w1 - w2) * 0.75 + (w2 - painted[2]) / 2;
  assert.ok(Math.abs(painted[0] - x) < 1e-8);
  assert.ok(
    Math.abs(batch.state.view.width - start * Math.exp(-160 * 0.0018)) < 1e-8,
  );
  for (let i = 0; i < 30; i++) batch.wheel(-120, 400);
  batch.wheel(120, 400);
  batch.flush(batch.frames);
  assert.equal(batch.state.view.width, 560 * Math.exp(120 * 0.0018));
  const mobile = setup({ compact: true });
  assert.equal(mobile.wheel(-120, 400), false);
  assert.equal(mobile.frames.size, 0);
  assert.equal(mobile.wheel(-120, 400, true), true);
  mobile.elements.zoomFit.emit("click");
  assert.equal(mobile.frames.size, 0);
  assert.equal(mobile.svg.viewBox, original);
});

function mobileSearch() {
  const { elements, selected } = setup({ compact: true, records: groups });
  const { searchInput: input, searchResults: list } = elements;
  input.focus = () => {};
  list.hidden = true;
  list.querySelectorAll = () => list.children.map((row) => row.children[0]);
  input.value = "梦";
  input.emit("input");
  const rows = list.querySelectorAll();
  assert.equal(rows.length, 10);
  rows.forEach((row, index) => {
    row.scrollIntoView = () => {
      list.scrollTop = index * 56;
    };
  });
  return { input, list, selected, rows };
}

test("手机搜索滚到末项后补空格，复用同序结果并让回车选择的首项可见", () => {
  const { input, list, selected, rows } = mobileSearch();
  input.emit("keydown", { key: "ArrowUp", preventDefault() {} });
  assert.equal(input["aria-activedescendant"], rows.at(-1).id);
  assert.ok(list.scrollTop > 0);
  input.value += " ";
  input.emit("input");
  assert.ok(list.querySelectorAll().every((row, i) => row === rows[i]));
  assert.equal(list.scrollTop, 0);
  assert.equal(input["aria-activedescendant"], rows[0].id);
  input.emit("keydown", { key: "Enter", preventDefault() {} });
  assert.deepEqual(selected, [rows[0].id.slice("search-option-".length)]);
});

test("组字期间由输入法处理方向、确认和取消，提交后可正常选团", () => {
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    const { input, list, selected, rows } = mobileSearch();
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) {
      input.emit("keydown", {
        key,
        ...composition,
        preventDefault: () => assert.fail("组字按键被拦截：" + key),
      });
      assert.equal(list.hidden, false);
      assert.equal(input["aria-activedescendant"], rows[0].id);
      assert.deepEqual(selected, []);
    }
    input.emit("compositionend");
    input.emit("input");
    for (const key of ["ArrowDown", "Enter"])
      input.emit("keydown", { key, preventDefault() {} });
    assert.deepEqual(selected, [rows[1].id.slice("search-option-".length)]);
    assert.equal(list.hidden, true);
  }
});

test("连续输入复用同团头像，重排后指针和键盘均按新位置选择，关闭后允许重试", () => {
  const records = [
    { ...group, id: "g001", name: "梦甲", sourceOrder: 1 },
    { ...group, id: "g002", name: "梦乙", sourceOrder: 2 },
  ];
  const { elements, selected } = setup({ records });
  const { searchInput: input, searchResults: results } = elements;
  input.focus = () => {};
  results.querySelectorAll = () =>
    results.children.map((row) => row.children[0]);
  function query(value) {
    input.value = value;
    input.emit("input");
    return results.querySelectorAll();
  }
  const [first, second] = query("梦");
  first.scrollIntoView = second.scrollIntoView = () => {};
  const image = second.children[0].children[0];
  image.emit("error");
  assert.equal(query("梦乙")[0], second);
  assert.equal(second.children[0].children[0], image);
  assert.equal(image.src, group.weiboAvatarPath || group.avatarPath);
  assert.equal(input["aria-activedescendant"], "search-option-g002");
  second.emit("click");
  assert.deepEqual(selected, ["g002"]);
  const [a, b] = query("梦");
  assert.notEqual(b, second);
  assert.equal(b.children[0].children[0].src, "thumb.webp");
  a.scrollIntoView = b.scrollIntoView = () => {};
  b.emit("pointermove");
  assert.equal(b["aria-selected"], "true");
  query("梦 ");
  assert.equal(a["aria-selected"], "true");
  assert.equal(b["aria-selected"], "false");
  for (const key of ["ArrowDown", "Enter"])
    input.emit("keydown", { key, preventDefault() {} });
  assert.deepEqual(selected, ["g002", "g002"]);
  assert.equal(results.hidden, true);
  assert.equal(input["aria-activedescendant"], undefined);
});

test("搜索缩略图失败保留原图，原图也失败才改用首字；详情和搜索去重直辖市", () => {
  for (const preview of ["thumb.webp", null]) {
    const { elements, formatRegionSlot } = setup({ preview });
    elements.searchInput.value = group.name;
    elements.searchInput.emit("input");
    const [avatar, copy] =
      elements.searchResults.children[0].children[0].children;
    const [image] = avatar.children;
    if (preview) {
      assert.equal(image.src, preview);
      image.emit("error");
      assert.equal(avatar.textContent, undefined);
      assert.equal(avatar.children[0], image);
    }
    assert.equal(image.src, group.weiboAvatarPath || group.avatarPath);
    image.emit("error");
    assert.equal(avatar.textContent, group.initials);
    assert.match(copy.children[1].textContent, / · 上海市 · /u);
    assert.equal(formatRegionSlot(group, "activity"), "上海市");
    assert.equal(
      formatRegionSlot(
        {
          regionPlacement: { activity: { province: "吉林省", city: "吉林市" } },
        },
        "activity",
      ),
      "吉林省 · 吉林",
    );
    const activity = { province: "广东省", city: "广州市", conflict: true };
    assert.equal(
      formatRegionSlot({ regionPlacement: { activity } }, "activity"),
      "广东省 · 广州（存在冲突，待人工复核）",
    );
  }
});

test("风格图筛选或重置替换到远处的团时，在保留缩放的同时将新目标移入视口", () => {
  for (const [width, height] of [
    [390, 220],
    [800, 400],
  ]) {
    for (const reset of [false, true]) {
      const { state, records, get, elements, applyFilters, regionKey } =
        mountLinkedMap();
      elements.svg.getBoundingClientRect = () => ({
        width,
        height,
        left: 0,
        top: 0,
      });
      const [a, b] = records;
      Object.assign(a, { x: 170, y: 135 });
      Object.assign(b, { x: world.width - 200, y: world.height - 150 });
      const span = { width: 600, height: (600 * height) / width };
      state.view = { x: b.x - 300, y: b.y - span.height / 2, ...span };
      state.fitted = false;
      if (reset) get("#reset-filters").emit("click");
      else {
        state.selectedProvinces.add(regionKey("甲地"));
        applyFilters();
      }
      assert.equal(state.selectedId, a.id);
      assert.equal(state.visibleGroups.size, 1);
      assert.equal(state.view.width, span.width);
      const v = state.view;
      assert.ok(
        a.x >= v.x &&
          a.x <= v.x + v.width &&
          a.y >= v.y &&
          a.y <= v.y + v.height,
        "筛选后选中团应落在屏幕内",
      );
    }
  }
});
