// The audit log's time window (src/core/auth.ts): rows older than AUDIT_KEEP leave once a day.
import { expect, test } from "bun:test";
import { audit, auditKeepMs, pruneAudit, readAudit, type AuditRow } from "../src/core/auth.ts";
import { MemoryKv } from "../src/journal/store.ts";

const D = 86_400_000;
const row = (at: number, tool = "t"): AuditRow => ({ at: new Date(at).toISOString(), key_id: null, key_name: null, via: "rest", tool, args: {}, ok: true, status: 200, result: null, ms: 1 });

test("AUDIT_KEEP is a timeframe: 30d by default, held to 1d..90d", () => {
  expect(auditKeepMs({})).toBe(30 * D);
  expect(auditKeepMs({ AUDIT_KEEP: "3d" })).toBe(3 * D);
  expect(auditKeepMs({ AUDIT_KEEP: "1h" })).toBe(1 * D);
  expect(auditKeepMs({ AUDIT_KEEP: "1y" })).toBe(30 * D);
});

test("rows older than the window go, once a day, and the newest stay", async () => {
  let t = Date.parse("2026-12-16T00:00:00Z");
  const kv = new MemoryKv(() => t);
  for (const d of [20, 10, 8, 6, 1]) await kv.push("agent:audit", row(t - d * D, `d${d}`), 100);
  expect(await pruneAudit(kv, t, 7 * D)).toBe(3);
  expect((await readAudit(kv)).map((r) => (r as AuditRow).tool)).toEqual(["d1", "d6"]);
  // The marker holds the next prune for a day.
  await kv.push("agent:audit", row(t - 30 * D, "old"), 100);
  expect(await pruneAudit(kv, t, 7 * D)).toBe(0);
  t += D + 1;
  expect(await pruneAudit(kv, t, 7 * D)).toBe(1);
});

test("audit() writes the row and applies the window", async () => {
  const t = Date.parse("2026-12-16T00:00:00Z");
  const kv = new MemoryKv(() => t);
  await kv.push("agent:audit", row(t - 31 * D, "old"), 100);
  await audit(kv, row(t, "new"));
  expect((await readAudit(kv)).map((r) => (r as AuditRow).tool)).toEqual(["new"]);
});
