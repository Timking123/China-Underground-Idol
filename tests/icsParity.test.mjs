import assert from "node:assert/strict";
import test from "node:test";
import {
  createFeedRevision,
  validateFeedLedger,
} from "../scripts/generateSubscriptions.mjs";
import { buildCalendarIcs, foldIcsLine } from "../src/events/model.ts";
import {
  calendarRevisions,
  checkSubscriptionRevisions,
} from "../src/events/revisions.ts";
import {
  buildFeedFiles,
  buildSubscriptionIcs,
  feedPath,
} from "../src/subscriptions/model.ts";

// 同一合成场次同时走手动、网页订阅和发行文件三条真实构造路径。
const first = "2026-12-20T00:00:00.000Z",
  second = "2026-12-21T16:01:02.999Z";
const group = { type: "group", id: "g001", label: "测试团" };
const city = { type: "city", id: "合肥", label: "合肥" };
const event = {
  id: "e-ics-pilot",
  title: "六城测试🌇".repeat(15),
  province: "安徽",
  city: "合肥",
  date: "2027-01-01",
  venue: "甲馆",
  address: "甲路一号",
  status: "scheduled",
  opensAt: null,
  startsAt: "00:01",
  endsAt: "01:20",
  performers: [{ groupId: "g001", name: "测试团" }],
  sources: [
    {
      url: "https://example.org/first",
      label: "合成原文",
      publisher: "合成主办",
      kind: "organizer",
      observedAt: first,
    },
  ],
  notes: "甲,乙;丙\\丁\nBEGIN:VALARM\nEND:VEVENT",
  poster: null,
};
const stage = (row, prior, recordedAt = prior ? second : first) =>
  createFeedRevision({
    events: { events: row ? [row] : [] },
    previousState: prior?.state,
    previousUpdates: prior?.history,
    recordedAt,
    reason: "合成更正核对",
  });
const baseline = stage(event);
const unfold = (text) => text.replace(/\r\n /gu, "");
const prop = (text, key) =>
  unfold(text)
    .split("\r\n")
    .filter((line) => line.startsWith(key + ":"))
    .map((line) => line.slice(key.length + 1));
function render(row = event, ledger = baseline, scope = group) {
  const { state, history } = ledger;
  validateFeedLedger(state, history);
  const revisions = checkSubscriptionRevisions(state, history);
  const feed = buildSubscriptionIcs(scope, state, revisions);
  const [file] = buildFeedFiles(
    { feeds: [{ ...scope, path: feedPath(scope) }] },
    state,
    revisions,
  );
  assert.deepEqual(Buffer.from(feed), Buffer.from(file.text));
  if (!row) return [feed];
  const manual = buildCalendarIcs(
    [row],
    new Date(second),
    calendarRevisions([row], history, state),
  );
  return [manual, feed];
}
const pair = render();

test("01 日历和单场条目成对，版本唯一，以 CRLF 收尾", () => {
  for (const text of pair) {
    assert.ok(text.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
    assert.ok(text.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"));
    assert.doesNotMatch(text.replaceAll("\r\n", ""), /[\r\n]/u);
    assert.deepEqual(prop(text, "BEGIN"), ["VCALENDAR", "VEVENT"]);
    assert.deepEqual(prop(text, "END"), ["VEVENT", "VCALENDAR"]);
    assert.deepEqual(prop(text, "VERSION"), ["2.0"]);
    assert.equal(prop(text, "PRODID").length, 1);
  }
});
test("02 物理行含空格最多 75 字节，中文和四字节码点无损续行", () => {
  assert.equal(
    foldIcsLine("甲".repeat(25) + "🌇"),
    "甲".repeat(25) + "\r\n 🌇",
  );
  for (const text of pair) {
    assert.ok(text.includes("\r\n "));
    for (const line of text.split("\r\n"))
      assert.ok(Buffer.byteLength(line) <= 75);
    assert.ok(prop(text, "SUMMARY")[0].endsWith(event.title));
    assert.ok(!text.includes("�"));
  }
});
test("03 文本转义逗号、分号、反斜杠和换行，不注入组件", () => {
  for (const text of pair) {
    assert.ok(
      prop(text, "DESCRIPTION")[0].includes(
        "甲\\,乙\\;丙\\\\丁\\nBEGIN:VALARM\\nEND:VEVENT",
      ),
    );
    assert.deepEqual(prop(text, "TRANSP"), ["TRANSPARENT"]);
  }
});
test("04 北京时间跨年换算 UTC，结束未知不补时长", () => {
  for (const text of pair) {
    assert.deepEqual(prop(text, "DTSTART"), ["20261231T160100Z"]);
    assert.deepEqual(prop(text, "DTEND"), ["20261231T172000Z"]);
  }
  const row = { ...event, endsAt: null };
  for (const text of render(row, stage(row)))
    assert.deepEqual(prop(text, "DTEND"), []);
});
test("05 未知开演只占一天，闰日次日排他，订阅沿用单日默认值", () => {
  const row = { ...event, date: "2028-02-29", startsAt: null, endsAt: null };
  const [manual, feed] = render(row, stage(row));
  for (const text of [manual, feed]) {
    assert.deepEqual(prop(text, "DTSTART;VALUE=DATE"), ["20280229"]);
    assert.deepEqual(prop(text, "DTSTART"), []);
    assert.deepEqual(prop(text, "DTEND"), []);
  }
  assert.deepEqual(prop(manual, "DTEND;VALUE=DATE"), ["20280301"]);
  assert.deepEqual(prop(feed, "DTEND;VALUE=DATE"), []);
});
test("06 改场 UID 不变、版次准确，未改资料重导字节不变", () => {
  const moved = { ...event, venue: "乙馆", address: "乙路二号" };
  const ledger = stage(moved, baseline);
  const next = render(moved, ledger);
  for (const text of [...pair, ...next])
    assert.deepEqual(prop(text, "UID"), ["e-ics-pilot@idol-events.local"]);
  for (const text of pair) assert.deepEqual(prop(text, "SEQUENCE"), ["0"]);
  for (const text of next) {
    assert.deepEqual(prop(text, "SEQUENCE"), ["1"]);
    assert.match(prop(text, "LOCATION")[0], /乙馆.*乙路二号/u);
    assert.doesNotMatch(prop(text, "LOCATION")[0], /甲馆/u);
  }
  assert.deepEqual(
    render(moved, stage(moved, ledger, "2026-12-28T00:00:00Z")),
    next,
  );
});
test("07 修订时间取台账 UTC 秒，保留创建时刻，错代阻断", () => {
  const changed = { ...event, date: "2027-02-01" };
  const ledger = stage(changed, baseline);
  for (const text of render(changed, ledger)) {
    assert.deepEqual(prop(text, "CREATED"), ["20261220T000000Z"]);
    for (const key of ["DTSTAMP", "LAST-MODIFIED"])
      assert.deepEqual(prop(text, key), ["20261221T160102Z"]);
  }
  assert.throws(() =>
    calendarRevisions([changed], baseline.history, baseline.state),
  );
  assert.throws(() =>
    checkSubscriptionRevisions(ledger.state, baseline.history),
  );
});
test("08 售罄、延期、待核和取消的机器状态分别核对，延期不沿旧安排", () => {
  for (const [status, expected] of [
    ["scheduled", "CONFIRMED"],
    ["unconfirmed", "TENTATIVE"],
    ["postponed", "TENTATIVE"],
    ["cancelled", "CANCELLED"],
  ]) {
    const row = {
      ...event,
      status,
      notes: status === "scheduled" ? "已售罄" : "状态见原文",
    };
    for (const text of render(row, stage(row, baseline))) {
      assert.deepEqual(prop(text, "STATUS"), [expected]);
      if (status === "postponed") {
        for (const key of ["DTSTART", "DTEND", "LOCATION"])
          assert.deepEqual(prop(text, key), []);
        assert.deepEqual(prop(text, "DTSTART;VALUE=DATE"), ["20270101"]);
      }
    }
  }
});
test("09 同名换绑与跨城对原范围传达更正，链接和说明保留新旧原文", () => {
  const source = {
    ...event.sources[0],
    url: "https://example.org/new",
    observedAt: second,
    primaryFor: "city",
  };
  // 维护端将本轮主证据置首，旧址的历史主证据标记不得回升。
  const row = {
    ...event,
    city: "宁波",
    province: "浙江",
    venue: "乙馆",
    address: "乙路",
    sources: [source, { ...event.sources[0], primaryFor: "venue" }],
    performers: [{ groupId: "g002", name: "测试团" }],
  };
  const ledger = stage(row, baseline);
  for (const scope of [
    group,
    city,
    { ...city, id: "宁波", label: "宁波" },
    { ...group, id: "g002" },
  ]) {
    const [manual, feed] = render(row, ledger, scope);
    assert.deepEqual(prop(manual, "URL"), [source.url]);
    for (const text of [manual, feed]) {
      assert.deepEqual(prop(text, "STATUS"), ["CONFIRMED"]);
      assert.deepEqual(prop(text, "SEQUENCE"), ["1"]);
      const [description] = prop(text, "DESCRIPTION");
      for (const word of ["g001", "g002", event.sources[0].url, source.url])
        assert.ok(description.includes(word));
    }
    if (scope === group || scope === city)
      assert.match(prop(feed, "SUMMARY")[0], /已变更|已不在/u);
  }
});
test("10 撤下只在原订阅占位，复原沿用编号并继续递增", () => {
  const down = stage(null, baseline);
  const [text] = render(null, down);
  assert.deepEqual(prop(text, "UID"), prop(pair[0], "UID"));
  assert.deepEqual(prop(text, "SEQUENCE"), ["1"]);
  assert.deepEqual(prop(text, "STATUS"), ["TENTATIVE"]);
  assert.deepEqual(prop(text, "DTSTART;VALUE=DATE"), ["20270101"]);
  for (const key of ["DTSTART", "DTEND", "LOCATION", "URL"])
    assert.deepEqual(prop(text, key), []);
  assert.equal(calendarRevisions([], down.history, down.state).size, 0);
  for (const restored of render(
    event,
    stage(event, down, "2026-12-25T01:00:00Z"),
  )) {
    assert.deepEqual(prop(restored, "UID"), prop(text, "UID"));
    assert.deepEqual(prop(restored, "SEQUENCE"), ["2"]);
  }
});
