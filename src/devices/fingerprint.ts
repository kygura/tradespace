// The fingerprint before an order, a switch to Automatic, a change of exchange keys, a key that can trade or a setup an
// auto account may fire (docs/server.md, "Devices and fingerprints"). A press without one is answered 428 with a challenge; the phone signs it once its owner has passed the
// fingerprint or PIN, and the page sends the same press again with the signature. A challenge is good for one press of one
// thing with those numbers, for two minutes.
//
// What decides is the device's id in its signed cookie and what is on record for it, never what a browser says it is:
//   1. a device with a fingerprint on record needs it, every time;
//   2. a computer that a phone's fingerprint has allowed keeps its two presses;
//   3. any other is refused, once a fingerprint has been set up anywhere. Before that there is nothing to skip, so
//      everything works as it did, except that a phone is asked to set its fingerprint up first.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { createHash } from "node:crypto";
import type { Proposal } from "../exec/approvals.ts";
import type { Kv } from "../journal/store.ts";
import { parseTimeframe } from "../timeframe.ts";
import { looksLikePhone, readDevices, updateDevices, type Devices, type Print } from "./store.ts";

export const CHALLENGE_LASTS = "2m";
const CHALLENGE_MS = parseTimeframe(CHALLENGE_LASTS)! * 60_000;
const OPEN_MAX = 200;

/** One thing to approve, down to its numbers: another order's, or this one with other numbers, is another string. */
export type Act = string;
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("base64url");
/** All of the order as it was shown. What changes while it waits (its status, why a try failed) is left out. */
export const approveAct = ({ status: _s, reasons: _r, decidedAt: _d, result: _x, ...order }: Proposal): Act => `approve:${digest(order)}`;
export const autoAct = (account: unknown): Act => `auto:${digest(account)}`;
export const keyAct = (what: string, key?: unknown, provider?: unknown): Act => `key:${digest([what, key ?? null, provider ?? null])}`;
/** Letting an agent key trade, or trade more: what is done, to which key, with what. */
export const agentKeyAct = (...what: unknown[]): Act => `agent-key:${digest(what)}`;
/** One press on a setup, with the setup as it was before it. */
export const setupAct = (tool: string, args: unknown, before: unknown): Act => `setup:${digest([tool, args, before])}`;
/** Writing a mandate or the exit record: which, and exactly what. */
export const rulesAct = (what: string, body: unknown): Act => `rules:${digest([what, body])}`;
/** Thrown inside a write that turned out to need the fingerprint. */
export class NeedsPrint extends Error {
  constructor(readonly act: Act) {
    super("this needs a fingerprint");
  }
}
export const allowAct = (device: string): Act => `allow:${device}`;
const SET_UP: Act = "set-up";

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (error: string, code: string) => json({ error, code }, 403);

export class Fingerprints {
  /** The challenges out now. In memory: a restart only means asking again. */
  #open = new Map<string, { device: string; act: Act; until: number }>();
  constructor(
    private readonly kv: Kv,
    private readonly now: () => number = Date.now,
  ) {}

  #issue(challenge: string, device: string, act: Act) {
    const now = this.now();
    for (const [k, c] of this.#open) if (c.until <= now) this.#open.delete(k);
    while (this.#open.size >= OPEN_MAX) this.#open.delete(this.#open.keys().next().value!);
    this.#open.set(challenge, { device, act, until: now + CHALLENGE_MS });
  }

  /** The challenge an answer signed, if it was this device's, for this act and in time. Used up either way. */
  #take(response: { response?: { clientDataJSON?: unknown } } | null, device: string, act: Act): string | null {
    let challenge: unknown;
    try {
      challenge = (JSON.parse(Buffer.from(String(response?.response?.clientDataJSON), "base64url").toString("utf8")) as { challenge?: unknown }).challenge;
    } catch {
      return null;
    }
    if (typeof challenge !== "string") return null;
    const c = this.#open.get(challenge);
    this.#open.delete(challenge);
    return c && c.device === device && c.act === act && c.until > this.now() ? challenge : null;
  }

  async #ask(device: string, p: Print, act: Act): Promise<Response> {
    const options = await generateAuthenticationOptions({ rpID: p.rpId, userVerification: "required", timeout: CHALLENGE_MS, allowCredentials: [{ id: p.id, transports: p.transports }] });
    this.#issue(options.challenge, device, act);
    return json({ error: "This needs your fingerprint. Reload the page and try again.", code: "fingerprint", options }, 428);
  }

  /** Null when the press may go on; else the answer to give. `answer` is the press's `fingerprint` field. `device` is
   * null for a request with no page behind it (a script with the password). */
  async check(req: Request, device: string | null, act: Act, answer: unknown, phoneOnly = false): Promise<Response | null> {
    const d = await readDevices(this.kv);
    const mine = device ? d.list[device] : undefined;
    if (device && mine?.print) {
      if (answer == null) return this.#ask(device, mine.print, act);
      return (await this.#verify(device, mine.print, act, answer as AuthenticationResponseJSON)) ? null : refuse("The fingerprint didn’t match this, or it came too late. Nothing was done. Try again.", "fingerprint_wrong");
    }
    if (phoneOnly) return refuse("Do this on the phone that has your fingerprint.", "phone_only");
    if (mine?.allowed) return null;
    if (looksLikePhone(req.headers)) return device ? refuse("Set up your fingerprint first: Accounts, This phone.", "set_up") : d.strict ? refuse("Sign in on the page to do this.", "set_up") : null;
    if (!d.strict) return null;
    return refuse("This computer can’t do this yet. Allow it on your phone first: Accounts, Signed in.", "allow_first");
  }

  async #verify(device: string, p: Print, act: Act, answer: AuthenticationResponseJSON): Promise<boolean> {
    const challenge = this.#take(answer, device, act);
    if (!challenge) return false;
    try {
      const v = await verifyAuthenticationResponse({
        response: answer, expectedChallenge: challenge, expectedOrigin: p.origin, expectedRPID: p.rpId, requireUserVerification: true,
        credential: { id: p.id, publicKey: new Uint8Array(Buffer.from(p.publicKey, "base64url")), counter: p.counter, transports: p.transports },
      });
      if (!v.verified) return false;
      let still = false;
      await updateDevices(this.kv, this.now(), (d) => {
        const now = d.list[device]?.print;
        // Removed while it was being checked.
        still = now?.id === p.id;
        if (!still || now!.counter === v.authenticationInfo.newCounter) return false;
        now!.counter = v.authenticationInfo.newCounter;
      });
      return still;
    } catch {
      return false;
    }
  }

  async setUpOptions(device: string, origin: string) {
    const options = await generateRegistrationOptions({
      rpName: "Tradespace", rpID: new URL(origin).hostname, userName: "Tradespace", userDisplayName: "Tradespace", attestationType: "none", timeout: CHALLENGE_MS,
      // The phone's own lock, and a key that stays on it.
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
    });
    this.#issue(options.challenge, device, SET_UP);
    return options;
  }

  /** The devices as stored after it, or null when the answer doesn't hold. */
  async setUp(device: string, origin: string, answer: RegistrationResponseJSON): Promise<Devices | null> {
    const challenge = this.#take(answer, device, SET_UP);
    if (!challenge) return null;
    const rpId = new URL(origin).hostname;
    const v = await verifyRegistrationResponse({ response: answer, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpId, requireUserVerification: true }).catch(() => null);
    if (!v?.verified || !v.registrationInfo) return null;
    const c = v.registrationInfo.credential;
    const at = new Date(this.now()).toISOString();
    const print: Print = { id: c.id, publicKey: Buffer.from(c.publicKey).toString("base64url"), counter: c.counter, ...(c.transports ? { transports: c.transports } : {}), rpId, origin, at };
    let done = false;
    const d = await updateDevices(this.kv, this.now(), (x) => {
      const mine = x.list[device];
      done = !!mine && !mine.print;
      if (!done) return false;
      mine!.print = print;
      delete mine!.allowed;
      x.strict ??= at;
    });
    return done ? d : null;
  }
}
