// The loop that rings the phones: every few seconds it looks whether the signal queue or the list of phones moved, sends
// what is new to each phone and records what went. A failed send is tried again until the alert is too old. It runs
// while a phone has alerts on, whatever SERVER_LOOPS says (src/server/main.ts).
import { ProposalStore, type Proposal } from "../exec/approvals.ts";
import type { Kv } from "../journal/store.ts";
import type { LoopSpec } from "../server/supervisor.ts";
import { parseTimeframe } from "../timeframe.ts";
import { PUSH_SENT_KEY, QUEUE_KEY, readQueue } from "../watch/queue.ts";
import { PHONES_KEY, pushKeys, readPhones, removePhone, rings } from "./phones.ts";
import { sendPush, type Send } from "./send.ts";
import { alertOf } from "./text.ts";

type Env = Record<string, string | undefined>;

export const PUSH_LOOP = "push";
const EVERY_MS = 5_000;
/** The wait before a failed send is tried again, doubling. */
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = parseTimeframe("5m")! * 60_000;
/** A sent alert is remembered while its item is on the queue, and this long at least. */
const SENT_KEEP = "1d";

/** Item id, then device id, then when it went. */
export type SentRecord = Record<string, Record<string, string>>;

export interface PushDeps {
  kv: Kv;
  env: Env;
  send?: Send;
  now?: () => number;
  log?: (m: string) => void;
}

/** One pass: a line for the health page, and whether an alert still waits to be tried again. It throws when a send failed. */
export function pusher(d: PushDeps): () => Promise<{ note: string; waiting: boolean }> {
  const now = d.now ?? Date.now;
  const send = d.send ?? sendPush;
  const retry = new Map<string, { at: number; wait: number }>();
  /** Sent but not yet on the record: kept here, so a store that blinks doesn't ring twice. */
  const unsaved: SentRecord = {};
  let seen = "";
  let note = "";

  async function save(onQueue: Set<string>): Promise<void> {
    if (!Object.keys(unsaved).length) return;
    const keep = now() - parseTimeframe(SENT_KEEP)! * 60_000;
    for (let i = 0; i < 6; i++) {
      const { value, version } = await d.kv.getVersioned(PUSH_SENT_KEY);
      const next: SentRecord = {};
      for (const [id, by] of Object.entries((value ?? {}) as SentRecord)) if (onQueue.has(id) || Object.values(by).some((t) => Date.parse(t) > keep)) next[id] = by;
      for (const [id, by] of Object.entries(unsaved)) next[id] = { ...next[id], ...by };
      if (await d.kv.setIfVersion(PUSH_SENT_KEY, version, next)) {
        for (const id of Object.keys(unsaved)) delete unsaved[id];
        return;
      }
    }
    throw new Error("the record of sent alerts kept changing");
  }

  return async () => {
    const versions = (await d.kv.versions([QUEUE_KEY, PHONES_KEY])).join();
    if (versions === seen && !retry.size && !Object.keys(unsaved).length) return { note, waiting: false };
    const keys = pushKeys(d.env);
    const phones = Object.values(await readPhones(d.kv)).filter((p) => rings(p, keys));
    const { queue } = await readQueue(d.kv);
    const sent = ((await d.kv.getVersioned(PUSH_SENT_KEY)).value ?? {}) as SentRecord;
    let proposals: Proposal[] = [];
    if (phones.length && queue.items.some((x) => x.kind === "order_proposed")) proposals = await new ProposalStore(d.kv).list(now());

    const live = new Set<string>();
    const due: Array<{ key: string; go: () => Promise<string | null> }> = [];
    for (const x of queue.items) {
      const alert = alertOf(x, now(), proposals);
      if (!alert) continue;
      for (const p of phones) {
        if (sent[x.id]?.[p.id] || unsaved[x.id]?.[p.id] || Date.parse(x.ts) < Date.parse(p.since)) continue;
        const key = `${p.id} ${x.id}`;
        live.add(key);
        const r = retry.get(key);
        if (r && r.at > now()) continue;
        due.push({
          key,
          go: async () => {
            const out = await send(p, { title: alert.title, tag: x.id, ...(alert.counts ? { until: alert.until } : {}) }, (alert.until - now()) / 1000, keys!);
            if (out.ok) {
              (unsaved[x.id] ??= {})[p.id] = new Date(now()).toISOString();
              retry.delete(key);
              return null;
            }
            if (out.gone) {
              // Only this registration: the phone may have made a new one while the send was out.
              if ((await readPhones(d.kv))[p.id]?.sub.endpoint === p.sub.endpoint) await removePhone(d.kv, p.id);
              d.log?.(`${p.name} no longer takes alerts: taken off the list`);
              retry.delete(key);
              return null;
            }
            const wait = r ? Math.min(r.wait * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
            retry.set(key, { at: now() + wait, wait });
            return out.error;
          },
        });
      }
    }
    for (const key of retry.keys()) if (!live.has(key)) retry.delete(key);
    const failed = (await Promise.all(due.map((x) => x.go()))).filter((e) => e != null);
    await save(new Set(queue.items.map((x) => x.id)));
    seen = versions;
    note = `${phones.length} phone${phones.length === 1 ? "" : "s"}`;
    if (failed.length) throw new Error(`${failed.length} of ${due.length} alerts not sent, trying again: ${failed[0]}`);
    return { note, waiting: retry.size > 0 };
  };
}

export function pushLoop(d: PushDeps): LoopSpec {
  return {
    name: PUSH_LOOP,
    staleMs: 5 * 60_000,
    async run(ctx) {
      const pass = pusher({ ...d, log: (m) => ctx.log(m) });
      for (;;) {
        try {
          const r = await pass();
          // Still waiting is not yet working: only a clean pass ends a run of failures.
          if (r.waiting) ctx.beat();
          else ctx.ok(r.note);
        } catch (e) {
          ctx.fail(e);
        }
        if (!(await ctx.sleep(EVERY_MS))) return;
      }
    },
  };
}
