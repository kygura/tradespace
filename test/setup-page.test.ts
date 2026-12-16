// /setup/turso (src/server/setup-page.ts): the Turso address and token from the browser into the encrypted file.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecrets } from "../src/server/secrets.ts";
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

test("with a Vercel token the save also sets both on the Vercel project and redeploys; the token is not stored", async () => {
  const calls: Array<{ url: string; body: unknown; auth: string }> = [];
  const fakeVercel = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null, auth: String((init.headers as Record<string, string>).authorization) });
    if (url.includes("/env")) return new Response(JSON.stringify({ created: [{}, {}], failed: [] }), { status: 201 });
    if (url.includes("/v6/deployments")) return new Response(JSON.stringify({ deployments: [{ uid: "dpl_1", name: "tradespace" }] }));
    return new Response(JSON.stringify({ id: "dpl_2" }));
  }) as unknown as typeof fetch;
  const env = envOf({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: new Date(Date.now() + 3600_000).toISOString(), VERCEL_SETUP_PROJECT: "prj_1", VERCEL_SETUP_TEAM: "team_1" });
  const h = setupPage({ env, fetch: fakeVercel });
  const path = `${SETUP_PATH}?link=${LINK}`;
  const form = (await h(new Request(base + path)))!;
  const html = await form.text();
  expect(html).toContain('name="vercel"');
  const t = /name="t" value="([^"]+)"/.exec(html)![1]!;
  const res = (await h(post(path, { t, url: "libsql://db-org.turso.io", token: "tk", vercel: "vcl_secret" })))!;
  const text = await res.text();
  expect(text).toContain("production is redeploying");
  expect(text).not.toContain("vcl_secret");
  expect(calls[0]!.url).toBe("https://api.vercel.com/v10/projects/prj_1/env?teamId=team_1&upsert=true");
  expect(calls[0]!.body).toEqual([
    expect.objectContaining({ key: "TURSO_DATABASE_URL", value: "libsql://db-org.turso.io", type: "encrypted", target: ["production"] }),
    expect.objectContaining({ key: "TURSO_AUTH_TOKEN", value: "tk", type: "sensitive", target: ["production"] }),
  ]);
  expect(calls[2]!.body).toEqual({ name: "tradespace", deploymentId: "dpl_1", target: "production" });
  expect(calls.every((c) => c.auth === "Bearer vcl_secret")).toBe(true);
  expect(JSON.stringify(readSecrets(env))).not.toContain("vcl_secret");
});

test("a Vercel refusal still saves on the server and says so without values", async () => {
  const refuse = (async () => new Response(JSON.stringify({ error: { code: "forbidden", message: "no" } }), { status: 403 })) as unknown as typeof fetch;
  const env = envOf({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: new Date(Date.now() + 3600_000).toISOString(), VERCEL_SETUP_PROJECT: "prj_1" });
  const h = setupPage({ env, fetch: refuse });
  const path = `${SETUP_PATH}?link=${LINK}`;
  const t = await formToken((await h(new Request(base + path)))!);
  const text = await (await h(post(path, { t, url: "libsql://db-org.turso.io", token: "tk", vercel: "v" })))!.text();
  expect(text).toContain("Vercel refused the settings (403 forbidden)");
  expect(readSecrets(env)).toMatchObject({ TURSO_AUTH_TOKEN: "tk" });
});
