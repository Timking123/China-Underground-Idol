import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createConsoleServer } from "../server.ts";
import { editorialSha256 } from "../editorial.ts";
import {
  createEditorialFixture,
  editorialDataset,
  editorialTime,
} from "./editorial-fixture.mjs";
import { resolveField } from "../../../src/content/correction.ts";

export const catalog = {
  schemaVersion: "idol-catalog-v1",
  archiveDate: "2026-09-18",
  groups: [
    {
      id: "g101",
      name: "合成星团",
      handle: "合成账号",
      aliases: ["旧称"],
      status: "活动中",
      isActive: true,
      founding: { province: null, city: null },
      activity: { province: "广东", city: "深圳市" },
      styleLabel: "待核",
      styleState: "uncertain",
      styleNote: "",
      tags: [],
      avatar: null,
      visual: null,
      officialUrl: null,
      wikiUrl: null,
      followers: null,
      sources: [
        {
          label: "合成档案来源",
          url: "https://example.org/group",
          observedAt: "2026-09-18",
          note: "",
        },
      ],
    },
  ],
};
export const ref = {
  kind: "event",
  id: editorialDataset.events[0].id,
  field: "venue",
};
export function proposal(target = ref, details = "合成星光现场", reason = "") {
  const resolved = resolveField(target, { ...catalog, ...editorialDataset });
  assert.ok(resolved);
  return {
    kind: target.kind === "event" ? "event" : "error",
    target: target.id,
    source: "https://example.org/editorial-proof",
    details,
    contact: "",
    website: "",
    consent: true,
    requestId: randomUUID(),
    correction: {
      ...target,
      reason,
      version: editorialSha256(resolved.material),
    },
  };
}
export const checked = {
  checked: true,
  observedAt: "2026-09-19T01:00:00.000Z",
  status: "reviewing",
  note: "已对照主办方原文",
};
export async function setup(t, browser = false) {
  const root = path.resolve("reports/field-correction");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(path.join(root, "fixture-"));
  const password = randomBytes(24).toString("base64url");
  const f = await createEditorialFixture(directory, password);
  let server;
  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    f.store.close();
    assert.equal(path.dirname(directory), root);
    rmSync(directory, { recursive: true, force: true });
  });
  mkdirSync(path.join(f.site, "assets"));
  writeFileSync(
    path.join(f.site, "assets/groups-data.js"),
    "window.IDOL_GROUPS_DATA=" + JSON.stringify(catalog) + ";\n",
  );
  const admin = path.join(directory, "admin");
  let port = 0;
  if (browser) {
    const probe = createServer();
    await new Promise((resolve, reject) =>
      probe.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
  }
  const origin = browser
    ? "http://127.0.0.1:" + port
    : "https://editor.example.invalid";
  server = createConsoleServer({
    store: f.store,
    origin,
    trustedProxy: !browser,
    devStatic: browser,
    adminDirectory: admin,
    siteDirectory: f.site,
    geo: {
      ready: false,
      locate: async () => ({ country: "未知", province: "未知", city: "未知" }),
      close() {},
    },
    now: () => editorialTime,
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(port, "127.0.0.1", resolve),
  );
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = {};
  async function request(route, method = "GET", body, headers = {}) {
    const response = await fetch(base + "/api/v1/" + route, {
      method,
      headers: {
        origin,
        "content-type": "application/json",
        "x-console-client-ip": "192.0.2.21",
        ...(route.startsWith("admin/") ? auth : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    return { ...result, status: response.status, headers: response.headers };
  }
  const username = "editorial-admin";
  if (!browser) {
    const login = await request("admin/login", "POST", { username, password });
    assert.equal(login.status, 200);
    auth.cookie = login.headers.get("set-cookie").split(";")[0];
    auth["x-csrf-token"] = login.data.csrf;
  }
  return {
    ...f,
    request,
    base,
    password,
    username,
    root,
    admin,
    submit: (body, headers) => request("feedback", "POST", body, headers),
    list: async () => (await request("admin/feedback")).data.items,
    review: (id, body, headers) =>
      request("admin/feedback/" + id, "PATCH", body, headers),
    edit: (feedbackId, overrides) =>
      request("admin/editorial", "POST", {
        requestId: randomUUID(),
        expectedVersion: 0,
        input: { ...f.input, feedbackId, ...overrides },
      }),
    replace: (patch) =>
      writeFileSync(
        path.join(f.site, "data/events.v1.json"),
        JSON.stringify({
          ...editorialDataset,
          events: [{ ...editorialDataset.events[0], ...patch }],
        }),
      ),
  };
}
