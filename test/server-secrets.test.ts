import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server/main.ts";
import { applySecrets, openSecrets, readSecrets, secretsFile, sealSecrets, storeSecret } from "../src/server/secrets.ts";

const quiet = () => {};
// Made up per run, so no literal looks like a credential.
const PW = randomUUID();
const OTHER_PW = randomUUID();
const KEY = `k-${randomUUID()}`;

describe("owner secrets on disk", () => {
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

  test("stored encrypted with mode 600; at boot it fills only what the env leaves unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "secrets-"));
    const env = { APP_PASSWORD: PW, DESK_STATE_DIR: join(dir, "desk") };
    storeSecret(env, "PROPR_API_KEY", KEY);
    const file = secretsFile(env);
    expect(readFileSync(file, "utf8")).not.toContain(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readSecrets(env)).toEqual({ PROPR_API_KEY: KEY });

    const boot: Record<string, string | undefined> = { ...env };
    expect(applySecrets(boot, quiet)).toEqual(["PROPR_API_KEY"]);
    expect(boot.PROPR_API_KEY).toBe(KEY);
    const host = { ...env, PROPR_API_KEY: "from-host" };
    expect(applySecrets(host, quiet)).toEqual([]);
    expect(host.PROPR_API_KEY).toBe("from-host");
    // Another password cannot open it: ignored, not a crash. The old name still opens it.
    expect(applySecrets({ APP_PASSWORD: OTHER_PW, DESK_STATE_DIR: env.DESK_STATE_DIR }, quiet)).toEqual([]);
    expect(readSecrets({ JOURNAL_PASSWORD: PW, DESK_STATE_DIR: env.DESK_STATE_DIR })).toEqual({ PROPR_API_KEY: KEY });
  });

  test("the key page is gone: its path goes to the website like any other page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "srv-sec-"));
    const srv = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", APP_PASSWORD: PW, JOURNAL_DATA: join(dir, "j.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: join(dir, "none") }, { log: quiet });
    const r = await srv.fetch(new Request("https://x.ample.run/setup/propr-key?link=abc"));
    expect(r.status).toBe(302);
    expect((await srv.fetch(new Request("https://x.ample.run/setup/propr-key", { method: "POST", body: "key=x" }))).status).toBe(404);
  });
});
