// Wrong site passwords, counted across every place that checks one (sign-in, Basic auth, the setup page). Past the limit
// the password is no longer compared until the window has passed; a page already signed in is never affected. Counted per
// caller as the last proxy saw it, and in total, since that address can be shared or made up.
const WINDOW_MS = 15 * 60_000;
const PER_CALLER = 10;
const TOTAL = 200;

export class LoginLimit {
  #fails: Array<{ at: number; who: string }> = [];
  constructor(private readonly now: () => number = Date.now) {}

  #recent() {
    const since = this.now() - WINDOW_MS;
    return (this.#fails = this.#fails.filter((f) => f.at > since));
  }

  blocked(req: Request): boolean {
    const r = this.#recent();
    const who = caller(req);
    return r.length >= TOTAL || r.filter((f) => f.who === who).length >= PER_CALLER;
  }

  /** `ok()` compares the password; it is not called while the caller is blocked. */
  check(req: Request, ok: () => boolean): boolean {
    if (this.blocked(req)) return false;
    if (ok()) return true;
    this.#fails.push({ at: this.now(), who: caller(req) });
    return false;
  }
}

const caller = (req: Request) => req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "direct";
