// One alert to one phone, encrypted for it by web-push. The error says what the push service answered and nothing else:
// its own words can hold the phone's address.
import type { Phone, PushKeys } from "./phones.ts";

/** Who sends, as the push services ask. They get no address of the owner's. */
const SUBJECT = "mailto:alerts@tradespace.invalid";
const TIMEOUT_MS = 10_000;

/** What web/public/sw.js reads. `until` (ms) only when the time left is worth showing. */
export type Note = { title: string; tag: string; until?: number };

/** `gone`: the phone no longer takes alerts from this registration. */
export type Sent = { ok: true } | { ok: false; gone: boolean; error: string };
export type Send = (phone: Phone, note: Note, ttlSec: number, keys: PushKeys) => Promise<Sent>;

export const topicOf = (tag: string) => new Bun.CryptoHasher("sha256").update(tag).digest("base64url").slice(0, 32);

export const sendPush: Send = async (phone, note, ttlSec, keys) => {
  try {
    const { sendNotification } = await import("web-push");
    const going = sendNotification(phone.sub, JSON.stringify(note), {
      vapidDetails: { subject: SUBJECT, publicKey: keys.publicKey, privateKey: keys.privateKey },
      TTL: Math.max(1, Math.floor(ttlSec)),
      urgency: "high",
      topic: topicOf(note.tag),
      timeout: TIMEOUT_MS,
    });
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([going, new Promise((_, no) => (timer = setTimeout(() => no(new Error("timeout")), TIMEOUT_MS)))]).finally(() => clearTimeout(timer));
    return { ok: true };
  } catch (e) {
    const status = (e as { statusCode?: number }).statusCode;
    return { ok: false, gone: status === 404 || status === 410, error: status ? `the push service answered ${status}` : "the push service didn’t answer" };
  }
};
