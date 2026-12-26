import {
  captureBrowserProof,
  sha256,
} from "../../runtime/private/src/sourceCapture.ts";
import {
  eventVerificationSnapshot,
  VERIFICATION_FIELDS,
} from "../../../src/events/verification.ts";
import { editorialBaseline } from "../editorial.ts";

const capturedAt = "2026-01-05T12:30:01.1+08:00";
const text = "本次演出改至合成乙馆。\n合成新路二号，入场请走南门。";
export const source = {
  id: "pilot-fixture",
  label: "合成更正",
  publisher: "合成主办",
  kind: "organizer",
  pinnedUrls: ["https://example.org/pilot"],
};
export function capture(overrides = {}, content = text) {
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt,
    captureMethod: "public-browser-visible-article",
    text: content,
    textSha256: sha256(content),
    links: [],
  };
  return captureBrowserProof(
    proof,
    Buffer.from(JSON.stringify(proof)),
    { ...source, ...overrides },
    { start: "本次", end: "南门。", complete: false },
    new Date("2026-01-06"),
  );
}

const observedAt = "2026-01-05T04:30:01.100Z";
const original = {
  id: "e-pilot",
  title: "测试演出",
  date: "2027-01-25",
  province: "安徽省",
  city: "合肥市",
  venue: "合成甲馆",
  address: "合成旧路一号",
  notes: "合成甲馆三楼集合",
  opensAt: null,
  startsAt: "15:00",
  endsAt: null,
  status: "scheduled",
  poster: null,
  performers: [],
  sources: [
    {
      url: source.pinnedUrls[0],
      label: source.label,
      kind: source.kind,
      publisher: source.publisher,
      observedAt,
    },
  ],
};
const second = {
  ...original,
  id: "e-second",
  venue: "合成乙馆",
  address: "合成新路二号",
  notes: "",
};
const events = [
  original,
  second,
  { ...second, id: "e-third", address: "合成新路三号" },
  {
    ...second,
    id: "e-other",
    province: "浙江省",
    city: "宁波",
    venue: "宁波合成馆",
  },
  { ...second, id: "e-cancelled", venue: "已取消的场馆", status: "cancelled" },
  { ...second, id: "e-missing", venue: "未核馆" },
  { ...second, id: "e-postponed", venue: "已延期的场馆", status: "postponed" },
];
export const master = JSON.stringify({
  schemaVersion: "idol-events-v1",
  updatedAt: observedAt,
  coverage: "partial",
  events,
});
export const baseline = editorialBaseline(Buffer.from(master));
export const checks = JSON.stringify({
  schemaVersion: "idol-event-verifications-v1",
  coverage: "partial",
  updatedAt: observedAt,
  records: events
    .filter((e) => e.id !== "e-missing")
    .map((e) => ({
      eventId: e.id,
      snapshot: eventVerificationSnapshot(e),
      outcome: "partial",
      checkedAt: observedAt,
      verifiedAt: observedAt,
      summary: "合成地址已核实",
      fields: Object.fromEntries(
        VERIFICATION_FIELDS.map((key) => [
          key,
          ["venue", "address"].includes(key) ? "verified" : "unverified",
        ]),
      ),
      evidence: [
        {
          url: source.pinnedUrls[0],
          publisher: source.publisher,
          role: source.kind,
          observedAt,
          result: "read",
          fields: ["venue", "address"],
          note: "合成地点",
        },
      ],
      changes: [],
    })),
});
