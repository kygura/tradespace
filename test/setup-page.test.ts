// /setup/turso (src/server/setup-page.ts): the Turso address and token from the browser into the encrypted file.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecrets, storeSecrets } from "../src/server/secrets.ts";
import { SETUP_PATH, setupPage } from "../src/server/setup-page.ts";

const base = "https://srv.example";
const LINK = "a".repeat(32);
const envOf = (extra: Record<string, string> = {}) => ({ APP_PASSWORD: "pw", SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "sec-")), "secrets.enc"), ...extra });
const formToken = async (res: Response) => /name="t" value="([^"]+)"/.exec(await res.text())?.[1] ?? "";
const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers }, body: new URLSearchParams(body).toString() });

test("other paths pass through; no password or link asks to sign in", async () => {
  const h = setupPage({ env: envOf() });
  expect(await h(new Request(base + "/other"))).toBeNull();
  expect((await h(new Request(base + SETUP_PATH)))!.status).toBe(401);
});

test("with the site password: both values stored encrypted, the server told, values in env", async () => {
  const env = envOf();
  let stored = 0;
  const h = setupPage({ env, onStored: () => stored++ });
  const auth = { authorization: `Basic ${btoa("x:pw")}` };
  const t = await formToken((await h(new Request(base + SETUP_PATH, { headers: auth })))!);
  const res = (await h(post(SETUP_PATH, { t, url: "libsql://tradespace-history-me.turso.io", token: "tok.en-123" }, auth)))!;
  expect(res.status).toBe(200);
  expect(await res.text()).not.toContain("tok.en-123");
  expect(stored).toBe(1);
  expect(readSecrets(env)).toMatchObject({ TURSO_DATABASE_URL: "libsql://tradespace-history-me.turso.io", TURSO_AUTH_TOKEN: "tok.en-123" });
  expect(env).toMatchObject({ TURSO_AUTH_TOKEN: "tok.en-123" });
});

test("a temporary link works once, then reads as expired, even after a restart", async () => {
  const until = new Date(Date.now() + 3600_000).toISOString();
  const env = envOf({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: until });
  const h = setupPage({ env });
  const path = `${SETUP_PATH}?link=${LINK}`;
  const t = await formToken((await h(new Request(base + path)))!);
  expect((await h(post(path, { t, url: "libsql://db-org.turso.io", token: "x" })))!.status).toBe(200);
  expect((await h(new Request(base + path)))!.status).toBe(410);
  const again = setupPage({ env: { ...envOf(), SERVER_SECRETS_FILE: env.SERVER_SECRETS_FILE, SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: until } });
  expect((await again(new Request(base + path)))!.status).toBe(410);
});

test("an expired or wrong link is refused", async () => {
  const h = setupPage({ env: envOf({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: new Date(Date.now() - 1000).toISOString() }) });
  expect((await h(new Request(`${base}${SETUP_PATH}?link=${LINK}`)))!.status).toBe(410);
  expect((await h(new Request(`${base}${SETUP_PATH}?link=wrong`)))!.status).toBe(410);
});

test("bad values, a stale form and another site's POST are refused; nothing stored", async () => {
  const env = envOf({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: new Date(Date.now() + 3600_000).toISOString() });
  const h = setupPage({ env });
  const path = `${SETUP_PATH}?link=${LINK}`;
  const t1 = await formToken((await h(new Request(base + path)))!);
  expect((await h(post(path, { t: t1, url: "https://evil.example/x?y", token: "x" })))!.status).toBe(400);
  const t2 = await formToken((await h(new Request(base + path)))!);
  expect((await h(post(path, { t: t2, url: "libsql://db-org.turso.io", token: "two words" })))!.status).toBe(400);
  expect((await h(post(path, { t: "stale", url: "libsql://db-org.turso.io", token: "x" })))!.status).toBe(400);
  const t3 = await formToken((await h(new Request(base + path)))!);
  expect((await h(post(path, { t: t3, url: "libsql://db-org.turso.io", token: "x" }, { "sec-fetch-site": "cross-site" })))!.status).toBe(403);
  expect(readSecrets(env)).toEqual({});
});

test("a secrets file another password sealed: the page says so, a link does not open, nothing is written", async () => {
  const env = envOf();
  storeSecrets(env, { PROPR_API_KEY: "k" });
  const before = readFileSync(env.SERVER_SECRETS_FILE, "utf8");
  const h = setupPage({ env: { ...env, APP_PASSWORD: "new", SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: new Date(Date.now() + 3600_000).toISOString() } });
  expect((await h(new Request(`${base}${SETUP_PATH}?link=${LINK}`)))!.status).toBe(410);
  const res = (await h(new Request(base + SETUP_PATH, { headers: { authorization: `Basic ${btoa("x:new")}` } })))!;
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("APP_PASSWORD_PREVIOUS");
  expect(readFileSync(env.SERVER_SECRETS_FILE, "utf8")).toBe(before);
});
