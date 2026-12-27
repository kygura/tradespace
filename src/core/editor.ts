// The edit pass: one Claude call that turns an agent's or his own raw notes into a clean journal entry. The raw text is
// always kept next to the result. Injected as a function so tests never call the API.
import Anthropic from "@anthropic-ai/sdk";
import { apiKey } from "../ask/backend.ts";
import { guarded } from "../llm-guard.ts";
import type { Kv } from "../journal/store.ts";

export const EDITOR_MODEL_DEFAULT = "claude-opus-5-5";

export type EditRequest = {
  kind: string;
  raw: string;
  /** A title he or the agent proposed, if any. */
  title?: string | null;
  assets: string[];
  tags: string[];
  period?: string | null;
  /** Set for a merge: the entry the new notes are folded into. */
  existing?: { title: string; body: string } | null;
};
export type EditResult = { title: string; body: string; model: string; warnings: string[] };
export type EditFn = (req: EditRequest) => Promise<EditResult>;

export const STYLE_RULES = `You edit entries for a trader's private journal. Turn the raw notes into one clean entry.

Voice
- Keep the author's voice and register: his words, his rhythm, his first person. Tighten, don't rewrite. Do not flatten it into a plain, wry or neutral tone.
- Concrete over abstract. Name the trade, the coin, the price level and the period whenever the notes give them. Keep every number and date from the notes; never invent one.
- One idea per entry. If the notes hold more than one idea, keep the main one and drop the rest.

Banned
- Em dashes and en dashes. Use a comma, a colon, parentheses or a new sentence.
- "This isn't X, it's Y" and every variant ("not X but Y", "less about X than Y").
- "structural", "structurally", "architecture" used as filler.
- An invented audience or skeptic: "nobody talks about", "what people miss", "most traders think", "you might think".
- A one-line closing kicker that repeats the paragraph. End on the last real point.
- Headings, bullet lists and bold, unless the raw notes use them.

Output
- title: short and plain, under 70 characters, no trailing period. Use the proposed title if it fits.
- body: markdown, usually one to three short paragraphs.`;

export const EDIT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { title: { type: "string" }, body: { type: "string" } },
  required: ["title", "body"],
};

/** Style problems a regex can see. The edit pass gets one retry with these listed. */
export function lintStyle(text: string): string[] {
  const w: string[] = [];
  if (/[—–]/.test(text)) w.push("contains an em or en dash");
  if (/\b(is|was|are|were)n['’]?t (just |only |really )?[^.,;]{1,60}[,;] (it|they|this)['’]?(s| is| are| was)\b/i.test(text)) w.push('uses a "this isn\'t X, it\'s Y" construction');
  if (/\b(structural|structurally|architecture)\b/i.test(text)) w.push('uses "structural" or "architecture"');
  if (/\b(nobody (talks|mentions|notices)|what (people|most people|everyone) miss|most traders (think|believe))/i.test(text)) w.push("invents an audience or skeptic");
  return w;
}

export function userTurn(r: EditRequest): string {
  const meta = [`kind: ${r.kind}`, r.title ? `proposed title: ${r.title}` : null, r.assets.length ? `assets: ${r.assets.join(", ")}` : null, r.tags.length ? `tags: ${r.tags.join(", ")}` : null, r.period ? `period: ${r.period}` : null].filter(Boolean).join("\n");
  const merge = r.existing ? `\n\nThis is a merge. Fold the new notes into the existing entry and return one entry that keeps the existing one's voice.\n\n<existing_entry>\n# ${r.existing.title}\n\n${r.existing.body}\n</existing_entry>` : "";
  return `${meta}${merge}\n\n<raw_notes>\n${r.raw}\n</raw_notes>`;
}

class BadOutput extends Error {}

/** The edit pass on the Claude API (null without ANTHROPIC_API_KEY: then the routine edits, src/ask/kinds.ts). `fetchFn` lets tests stub the HTTP layer. */
export function claudeEditor(env: Record<string, string | undefined>, kv: Kv, fetchFn: typeof fetch = fetch): EditFn | null {
  const key = apiKey(env);
  if (!key) return null;
  const model = env.EDITOR_MODEL?.trim() || EDITOR_MODEL_DEFAULT;
  const client = new Anthropic({ apiKey: key, fetch: fetchFn, maxRetries: 2, timeout: 120_000 });
  const call = async (messages: Anthropic.Beta.BetaMessageParam[]) => {
    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await guarded({ kv, env }, () => client.beta.messages.create({
        model,
        max_tokens: 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: STYLE_RULES, cache_control: { type: "ephemeral" } }],
        output_config: { effort: "medium", format: { type: "json_schema", schema: EDIT_SCHEMA } },
        messages,
      }));
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) throw new Error("edit pass: Claude API is rate limited, try again in a minute");
      if (e instanceof Anthropic.AuthenticationError) throw new Error("edit pass: Claude API rejected ANTHROPIC_API_KEY");
      if (e instanceof Anthropic.APIError) throw new Error(`edit pass: Claude API ${`${e.status ?? ""} ${e.message}`.trim()}`, { cause: e });
      throw e;
    }
    if (msg.stop_reason === "refusal") throw new Error(`edit pass: Claude declined (${msg.stop_details?.category ?? "unspecified"})`);
    if (msg.stop_reason === "max_tokens") throw new Error("edit pass: ran out of output room");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    let out: { title?: unknown; body?: unknown };
    try {
      out = JSON.parse(text);
    } catch {
      throw new BadOutput("edit pass: Claude's answer was not the JSON asked for");
    }
    if (typeof out.title !== "string" || typeof out.body !== "string" || !out.body.trim()) throw new BadOutput("edit pass: empty entry");
    return { msg, title: out.title.trim(), body: out.body.trim() };
  };
  return async (r) => {
    const first: Anthropic.Beta.BetaMessageParam = { role: "user", content: userTurn(r) };
    // Unusable output gets one more call, then fails (each call is counted by the daily caps).
    let got = await call([first]).catch((err) => (err instanceof BadOutput ? call([first]) : Promise.reject(err)));
    let warnings = lintStyle(`${got.title}\n${got.body}`);
    if (warnings.length) {
      // One retry with the problems named, in the same conversation.
      const again = await call([first, { role: "assistant", content: got.msg.content.filter((b) => b.type === "text") as Anthropic.Beta.BetaContentBlockParam[] }, { role: "user", content: `Fix these and return the whole entry again: ${warnings.join("; ")}.` }]).catch(() => null);
      if (again) {
        got = again;
        warnings = lintStyle(`${got.title}\n${got.body}`);
      }
    }
    return { title: got.title.slice(0, 120), body: got.body, model: got.msg.model, warnings };
  };
}
