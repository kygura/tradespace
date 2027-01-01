// The headers on the built page, from this server and from Vercel, and the answer to a malformed address.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server/main.ts";
import { PAGE_HEADERS } from "../src/server/page-headers.ts";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("vercel.json sends the same headers, and the policy knows the page's inline script", () => {
  const { headers } = JSON.parse(read("vercel.json")) as { headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> };
  expect(headers.map((h) => h.source)).toEqual(["/(.*)"]);
  expect(Object.fromEntries(headers[0]!.headers.map((h) => [h.key, h.value]))).toEqual(PAGE_HEADERS);
  const inline = [...read("web/index.html").matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => createHash("sha256").update(m[1]!).digest("base64"));
  expect(inline).toHaveLength(1);
  expect(PAGE_HEADERS["Content-Security-Policy-Report-Only"]).toContain(`'sha256-${inline[0]}'`);
});

test("the server's page carries them; a malformed address is a 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  const s = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: dir }, { log: () => {} });
  const page = await s.fetch(new Request("http://x/plans"));
  for (const [k, v] of Object.entries(PAGE_HEADERS)) expect(page.headers.get(k)).toBe(v);
  for (const p of ["/%E0%A4%A", "/api/inbox/%E0%A4%A"]) expect((await s.fetch(new Request(`http://x${p}`))).status).toBe(400);
});
