import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp } from "./server.js";
import type { Upstream } from "./upstream.js";

const INDEX = "<!doctype html><title>x</title>";
const JS = Array.from({ length: 1000 }, (_, i) => String(i % 10)).join("");

let webDist: string;
let app: ReturnType<typeof makeApp>;

beforeAll(() => {
  webDist = mkdtempSync(join(tmpdir(), "lite-dist-"));
  writeFileSync(join(webDist, "index.html"), INDEX);
  writeFileSync(join(webDist, "app.js"), JS);
  writeFileSync(join(webDist, "empty.css"), "");
  app = makeApp({
    config: {
      port: 0,
      upstreamUrl: "http://up.test",
      upstreamApiKey: "k",
      webDist,
      nominatimUrl: "http://nominatim.test",
      nominatimUserAgent: "test-agent",
    },
    upstream: {} as Upstream,
  });
});
afterAll(() => rmSync(webDist, { recursive: true }));

const get = (path: string, range: string, method = "GET") =>
  app.request(path, { method, headers: { range } });

describe("Range on static files", () => {
  it.each([
    ["bytes=0-99", 0, 99],
    ["bytes=100-", 100, 999],
    ["bytes=-100", 900, 999],
    ["bytes=0-0", 0, 0],
    ["bytes=999-", 999, 999],
    ["bytes=990-5000", 990, 999],
    ["bytes=-5000", 0, 999],
    ["Bytes=0-9", 0, 9],
  ])("%s → 206 with those bytes", async (range, start, end) => {
    const res = await get("/app.js", range);
    expect(res.status).toBe(206);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/1000`);
    expect(res.headers.get("content-length")).toBe(String(end - start + 1));
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    expect(await res.text()).toBe(JS.slice(start, end + 1));
  });

  it.each([
    "bytes=1000-",
    "bytes=5000-6000",
    "bytes=-0",
    `bytes=${"9".repeat(400)}-`,
  ])("%s → 416 with the size", async (range) => {
    const res = await get("/app.js", range);
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */1000");
    expect(res.headers.get("content-length")).toBe("0");
    expect(await res.text()).toBe("");
  });

  it.each([
    "bytes=abc",
    "bytes=-",
    "bytes=5-1",
    "bytes=5000-1",
    "bytes=0-9,20-29",
    "bytes=5000-,6000-",
    "lines=0-9",
    "0-9",
  ])("%s is ignored → the whole file, 200", async (range) => {
    const res = await get("/app.js", range);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-range")).toBeNull();
    expect(await res.text()).toBe(JS);
  });

  it("covers the index.html fallback and an empty file", async () => {
    const page = await get("/some/route", "bytes=0-8");
    expect(page.status).toBe(206);
    expect(await page.text()).toBe(INDEX.slice(0, 9));
    expect((await get("/some/route", "bytes=5000-")).status).toBe(416);
    const empty = await get("/empty.css", "bytes=0-");
    expect(empty.status).toBe(416);
    expect(empty.headers.get("content-range")).toBe("bytes */0");
    expect((await get("/empty.css", "bytes=-5")).status).toBe(416);
  });

  it("applies to GET only, and not to the API", async () => {
    const head = await get("/app.js", "bytes=5000-", "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("1000");
    expect((await get("/app.js", "bytes=5000-", "POST")).status).toBe(200);
    expect((await get("/api/health", "bytes=0-3")).status).toBe(200);
  });
});
