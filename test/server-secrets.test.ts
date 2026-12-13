import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server/main.ts";
import { applySecrets, openSecrets, readSecrets, secretsFile, secretsHttp, sealSecrets, SECRETS_PATH } from "../src/server/secrets.ts";

const quiet = () => {};
const auth = (pw: string) => ({ authorization: `Basic ${btoa(`owner:${pw}`)}` });
const base = "https://x.ample.run";

function setup(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "secrets-"));
  const env: Record<string, string | undefined> = { JOURNAL_PASSWORD: "pw-1", DESK_STATE_DIR: join(dir, "desk"), ...extra };
  const stored: string[] = [];
  const h = secretsHttp({ env, onStored: (n) => stored.push(n) });
  const form = async () => {
    const r = await h(new Request(base + SECRETS_PATH, { headers: auth("pw-1") }));
    const html = await r!.text();
    return { r: r!, html, token: /name="t" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  const post = (body: Record<string, string>, headers: Record<string, string> = auth("pw-1")) =>
    h(new Request(base + SECRETS_PATH, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() }));
  return { dir, env, h, form, post, stored };
}

describe("owner secrets page", () => {
  test("sealed with the password: opens with it, not with another", () => {
    const sealed = sealSecrets({ PROPR_API_KEY: "k-123", OTHER: "x" }, "pw");
    expect(sealed).not.toContain("k-123");
    expect(openSecrets(sealed, "pw")).toEqual({ PROPR_API_KEY: "k-123" });
    expect(() => openSecrets(sealed, "nope")).toThrow();
  });

  test("the file sits beside the desk's state dir unless SERVER_SECRETS_FILE says otherwise", () => {
    expect(secretsFile({ DESK_STATE_DIR: "/data/desk" })).toBe("/data/secrets/secrets.enc");
    expect(secretsFile({})).toBe("state/secrets/secrets.enc");
    expect(secretsFile({ SERVER_SECRETS_FILE: "/x/s.enc" })).toBe("/x/s.enc");
  });

  test("asks for the password, then takes the key once, stores it encrypted and never echoes it", async () => {
    const s = setup();
    expect((await s.h(new Request(base + SECRETS_PATH)))!.status).toBe(401);
    expect((await s.h(new Request(base + SECRETS_PATH, { headers: auth("wrong") })))!.status).toBe(401);
    expect(await s.h(new Request(base + "/other"))).toBeNull();

    const { r, html, token } = await s.form();
    expect(r.status).toBe(200);
    expect(html).toContain('type="password"');
    expect(r.headers.get("cache-control")).toBe("no-store");

    const saved = await s.post({ t: token, key: "propr-secret-abc" });
    expect(saved!.status).toBe(200);
    expect(await saved!.text()).not.toContain("propr-secret-abc");
    expect(s.stored).toEqual(["PROPR_API_KEY"]);
    const file = secretsFile(s.env);
    expect(readFileSync(file, "utf8")).not.toContain("propr-secret-abc");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readSecrets({ JOURNAL_PASSWORD: "pw-1", DESK_STATE_DIR: s.env.DESK_STATE_DIR })).toEqual({ PROPR_API_KEY: "propr-secret-abc" });

    // One time: no form, and a replayed or new POST changes nothing.
    const again = await s.form();
    expect(again.token).toBe("");
    expect(again.html).toContain("is set");
    expect((await s.post({ t: token, key: "other" }))!.status).toBe(400);
    expect(readSecrets(s.env).PROPR_API_KEY).toBe("propr-secret-abc");
  });

  test("refuses a cross-site post, a stale form token and a multi-line value", async () => {
    const s = setup();
    const { token } = await s.form();
    expect((await s.post({ t: token, key: "k" }, { ...auth("pw-1"), origin: "https://evil.example" }))!.status).toBe(403);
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
    const boot: Record<string, string | undefined> = { JOURNAL_PASSWORD: "pw-1", DESK_STATE_DIR: t.env.DESK_STATE_DIR };
    expect(applySecrets(boot, quiet)).toEqual(["PROPR_API_KEY"]);
    expect(boot.PROPR_API_KEY).toBe("from-page");
    const host = { ...boot, PROPR_API_KEY: "from-host" };
    expect(applySecrets(host, quiet)).toEqual([]);
    expect(host.PROPR_API_KEY).toBe("from-host");
    // Another password cannot open it: ignored, not a crash.
    expect(applySecrets({ JOURNAL_PASSWORD: "changed", DESK_STATE_DIR: t.env.DESK_STATE_DIR }, quiet)).toEqual([]);
  });

  test("the server serves the page and is not redirected to the website", async () => {
    const dir = mkdtempSync(join(tmpdir(), "srv-sec-"));
    const srv = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_PASSWORD: "pw-1", JOURNAL_DATA: join(dir, "j.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: join(dir, "none") }, { log: quiet });
    expect((await srv.fetch(new Request(base + SECRETS_PATH))).status).toBe(401);
    expect((await srv.fetch(new Request(base + SECRETS_PATH, { headers: auth("pw-1") }))).status).toBe(200);
  });
});
