import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server/main.ts";
import { applySecrets, openSecrets, readSecrets, sameSite, secretsFile, secretsHttp, sealSecrets, SECRETS_PATH } from "../src/server/secrets.ts";

const quiet = () => {};
// Made up per run, so no literal looks like a credential.
const PW = randomUUID();
const OTHER_PW = randomUUID();
const KEY = `k-${randomUUID()}`;
const auth = (pw: string) => ({ authorization: `Basic ${btoa(`owner:${pw}`)}` });
const base = "https://x.ample.run";

function setup(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "secrets-"));
  const env: Record<string, string | undefined> = { APP_PASSWORD: PW, DESK_STATE_DIR: join(dir, "desk"), ...extra };
  const stored: string[] = [];
  const h = secretsHttp({ env, onStored: (n) => stored.push(n) });
  const form = async () => {
    const r = await h(new Request(base + SECRETS_PATH, { headers: auth(PW) }));
    const html = await r!.text();
    return { r: r!, html, token: /name="t" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  const post = (body: Record<string, string>, headers: Record<string, string> = auth(PW)) =>
    h(new Request(base + SECRETS_PATH, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() }));
  return { dir, env, h, form, post, stored };
}

describe("owner secrets page", () => {
  test("sealed with the password: opens with it, not with another", () => {
    const sealed = sealSecrets({ PROPR_API_KEY: KEY, OTHER: "x" }, PW);
    expect(sealed).not.toContain(KEY);
    expect(openSecrets(sealed, PW)).toEqual({ PROPR_API_KEY: KEY });
    expect(() => openSecrets(sealed, OTHER_PW)).toThrow();
  });

  test("the file sits beside the desk's state dir unless SERVER_SECRETS_FILE says otherwise", () => {
    expect(secretsFile({ DESK_STATE_DIR: "/data/desk" })).toBe("/data/secrets/secrets.enc");
    expect(secretsFile({})).toBe("state/secrets/secrets.enc");
    expect(secretsFile({ SERVER_SECRETS_FILE: "/x/s.enc" })).toBe("/x/s.enc");
  });

  test("asks for the password, then takes the key once, stores it encrypted and never echoes it", async () => {
    const s = setup();
    expect((await s.h(new Request(base + SECRETS_PATH)))!.status).toBe(401);
    expect((await s.h(new Request(base + SECRETS_PATH, { headers: auth(OTHER_PW) })))!.status).toBe(401);
    expect(await s.h(new Request(base + "/other"))).toBeNull();

    const { r, html, token } = await s.form();
    expect(r.status).toBe(200);
    expect(html).toContain('type="password"');
    expect(r.headers.get("cache-control")).toBe("no-store");

    const saved = await s.post({ t: token, key: KEY });
    expect(saved!.status).toBe(200);
    expect(await saved!.text()).not.toContain(KEY);
    expect(s.stored).toEqual(["PROPR_API_KEY"]);
    const file = secretsFile(s.env);
    expect(readFileSync(file, "utf8")).not.toContain(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readSecrets({ APP_PASSWORD: PW, DESK_STATE_DIR: s.env.DESK_STATE_DIR })).toEqual({ PROPR_API_KEY: KEY });

    // One time: no form, and a replayed or new POST changes nothing.
    const again = await s.form();
    expect(again.token).toBe("");
    expect(again.html).toContain("is set");
    expect((await s.post({ t: token, key: "other" }))!.status).toBe(400);
    expect(readSecrets(s.env).PROPR_API_KEY).toBe(KEY);
  });

  test("refuses a cross-site post, a stale form token and a multi-line value", async () => {
    const s = setup();
    const { token } = await s.form();
    expect((await s.post({ t: token, key: "k" }, { ...auth(PW), origin: "https://evil.example" }))!.status).toBe(403);
    expect((await s.post({ t: "made-up", key: "k" }))!.status).toBe(400);
    const second = await s.form();
    expect((await s.post({ t: second.token, key: "two words" }))!.status).toBe(400);
    expect(existsSync(secretsFile(s.env))).toBe(false);
  });

  test("a key already in the env shows no form; at boot the file fills only what the env leaves unset", async () => {
    const s = setup({ PROPR_API_KEY: "from-host" });
    expect((await s.form()).token).toBe("");

    const t = setup();
    const { token } = await t.form();
    await t.post({ t: token, key: "from-page" });
    const boot: Record<string, string | undefined> = { APP_PASSWORD: PW, DESK_STATE_DIR: t.env.DESK_STATE_DIR };
    expect(applySecrets(boot, quiet)).toEqual(["PROPR_API_KEY"]);
    expect(boot.PROPR_API_KEY).toBe("from-page");
    const host = { ...boot, PROPR_API_KEY: "from-host" };
    expect(applySecrets(host, quiet)).toEqual([]);
    expect(host.PROPR_API_KEY).toBe("from-host");
    // Another password cannot open it: ignored, not a crash.
    expect(applySecrets({ APP_PASSWORD: OTHER_PW, DESK_STATE_DIR: t.env.DESK_STATE_DIR }, quiet)).toEqual([]);
  });

  test("a temporary link needs no password, replaces a stored key once, and dies with use or time", async () => {
    const LINK = randomUUID() + randomUUID();
    let t = Date.parse("2026-12-13T12:00:00Z");
    const s = setup();
    s.env.SERVER_SETUP_LINK = LINK;
    s.env.SERVER_SETUP_LINK_UNTIL = "2026-12-13T13:00:00Z";
    const h = secretsHttp({ env: s.env, now: () => t });
    const url = `${base}${SECRETS_PATH}?link=${LINK}`;
    const open = async () => {
      const r = (await h(new Request(url)))!;
      const html = await r.text();
      return { r, html, token: /name="t" value="([^"]+)"/.exec(html)?.[1] ?? "" };
    };
    const send = (token: string, key: string) =>
      h(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token, key }).toString() }));

    // A key saved earlier with the password.
    const first = await s.form();
    await s.post({ t: first.token, key: KEY });

    const a = await open();
    expect(a.r.status).toBe(200);
    expect(a.html).toContain("replaces");
    const NEW = `n-${randomUUID()}`;
    expect((await send(a.token, NEW))!.status).toBe(200);
    expect(readSecrets(s.env).PROPR_API_KEY).toBe(NEW);

    // Used: gone, also for a fresh handler (a restart).
    expect((await h(new Request(url)))!.status).toBe(410);
    expect((await secretsHttp({ env: s.env, now: () => t })(new Request(url)))!.status).toBe(410);

    // A wrong token or an expired link: no form.
    const u = setup();
    u.env.SERVER_SETUP_LINK = LINK;
    u.env.SERVER_SETUP_LINK_UNTIL = "2026-12-13T13:00:00Z";
    const hu = secretsHttp({ env: u.env, now: () => t });
    expect((await hu(new Request(`${base}${SECRETS_PATH}?link=${randomUUID()}`)))!.status).toBe(410);
    t = Date.parse("2026-12-13T13:00:01Z");
    expect((await hu(new Request(url)))!.status).toBe(410);
    // Without the link the password is still asked.
    expect((await hu(new Request(base + SECRETS_PATH)))!.status).toBe(401);
  });

  test("behind a proxy the browser's origin matches the public host, not the inner URL", async () => {
    const inner = new URL("http://10.0.0.5:8080" + SECRETS_PATH);
    const h = (o: Record<string, string>) => new Request(inner, { method: "POST", headers: o });
    expect(sameSite(h({ origin: "https://pedqpq3xjnzx.ample.run", host: "pedqpq3xjnzx.ample.run" }), inner)).toBe(true);
    expect(sameSite(h({ origin: "https://pedqpq3xjnzx.ample.run", host: "10.0.0.5:8080", "x-forwarded-host": "pedqpq3xjnzx.ample.run" }), inner)).toBe(true);
    expect(sameSite(h({ origin: "https://evil.example", host: "pedqpq3xjnzx.ample.run" }), inner)).toBe(false);
    expect(sameSite(h({ origin: "null", host: "pedqpq3xjnzx.ample.run" }), inner)).toBe(false);
    expect(sameSite(h({}), inner)).toBe(true);
    // A no-referrer page makes the browser send Origin: null on its own form; Sec-Fetch-Site still says same-origin.
    expect(sameSite(h({ origin: "null", "sec-fetch-site": "same-origin" }), inner)).toBe(true);
    expect(sameSite(h({ origin: "https://pedqpq3xjnzx.ample.run", host: "pedqpq3xjnzx.ample.run", "sec-fetch-site": "cross-site" }), inner)).toBe(false);

    // The whole save through the link with the inner URL and the public Origin.
    const LINK = randomUUID() + randomUUID();
    const s = setup({ SERVER_SETUP_LINK: LINK, SERVER_SETUP_LINK_UNTIL: "2999-01-01T00:00:00Z" });
    const hp = secretsHttp({ env: s.env });
    const at = `http://10.0.0.5:8080${SECRETS_PATH}?link=${LINK}`;
    const html = await (await hp(new Request(at, { headers: { host: "pedqpq3xjnzx.ample.run" } })))!.text();
    const token = /name="t" value="([^"]+)"/.exec(html)![1]!;
    const r = await hp(new Request(at, { method: "POST", headers: { host: "pedqpq3xjnzx.ample.run", origin: "https://pedqpq3xjnzx.ample.run", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token, key: KEY }).toString() }));
    expect(r!.status).toBe(200);
    expect(readSecrets(s.env).PROPR_API_KEY).toBe(KEY);
  });

  test("the server serves the page and is not redirected to the website", async () => {
    const dir = mkdtempSync(join(tmpdir(), "srv-sec-"));
    const srv = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", APP_PASSWORD: PW, JOURNAL_DATA: join(dir, "j.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: join(dir, "none") }, { log: quiet });
    expect((await srv.fetch(new Request(base + SECRETS_PATH))).status).toBe(401);
    expect((await srv.fetch(new Request(base + SECRETS_PATH, { headers: auth(PW) }))).status).toBe(200);
  });
});
