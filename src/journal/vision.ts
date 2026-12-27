// Screenshot to trade fields. One call to Claude through the SDK with the image; a JSON schema output (structured
// output) returns the fields. The page only fills the form with them: he checks them and the gate runs before anything
// is logged.
import Anthropic from "@anthropic-ai/sdk";
import { apiKey } from "../ask/backend.ts";
import { guarded } from "../llm-guard.ts";
import type { Kv } from "./store.ts";

export const VISION_MODEL_DEFAULT = "claude-sonnet-5-5";
const TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export type ReadFields = {
  firm: "breakout" | "propr" | null;
  pair: string | null;
  side: "long" | "short" | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  size_units: number | null;
  size_usd: number | null;
  leverage: number | null;
  status: "open" | "pending" | "closed" | null;
  exit: number | null;
  pnl_usd: number | null;
  notes: string;
};

const nullableNum = (description?: string) => ({ type: ["number", "null"], ...(description ? { description } : {}) });

export const FIELDS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    firm: { type: ["string", "null"], enum: ["breakout", "propr", null], description: "Prop firm whose dashboard this is, if recognisable." },
    pair: { type: ["string", "null"], description: "Base coin only, upper case, e.g. BTC, ETH, SOL, HYPE." },
    side: { type: ["string", "null"], enum: ["long", "short", null] },
    entry: nullableNum("Average entry price."),
    stop: nullableNum("Stop-loss trigger price, only if shown."),
    target: nullableNum("Take-profit price, only if shown."),
    size_units: nullableNum("Position size in coins."),
    size_usd: nullableNum("Position notional in USD."),
    leverage: nullableNum(),
    status: { type: ["string", "null"], enum: ["open", "pending", "closed", null] },
    exit: nullableNum("Exit price if the trade is closed."),
    pnl_usd: nullableNum("Realized or unrealized P&L in USD as shown."),
    notes: { type: "string", description: "One short line on anything unclear, or empty." },
  },
  required: ["firm", "pair", "side", "entry", "stop", "target", "size_units", "size_usd", "leverage", "status", "exit", "pnl_usd", "notes"],
};

export const VISION_PROMPT =
  "This is a screenshot from a crypto perps prop-firm dashboard (Breakout or Propr). Read the one position or order it shows and return its fields. Use null for anything the image does not show; never guess a stop or target that is not visible. Prices may use a comma or a dot as the thousands separator; return plain numbers.";

export function checkImage(image: Uint8Array, mediaType: string): void {
  if (!TYPES.has(mediaType)) throw new Error("Send a PNG, JPEG, WebP or GIF screenshot");
  if (image.byteLength > MAX_IMAGE_BYTES) throw new Error("Screenshot over 4 MB");
}

/** Reads it over the Anthropic API (AI_BACKEND=api). `fetchFn` is handed to the SDK client, so tests can stub the HTTP layer. */
export async function readScreenshot(image: Uint8Array, mediaType: string, env: Record<string, string | undefined>, kv: Kv, fetchFn: typeof fetch = fetch): Promise<ReadFields> {
  const key = apiKey(env);
  if (!key) throw new Error("The API is not the AI backend: set AI_BACKEND=api and ANTHROPIC_API_KEY");
  checkImage(image, mediaType);
  const client = new Anthropic({ apiKey: key, fetch: fetchFn, maxRetries: 1, timeout: 60_000 });
  // Unparseable output: one more try, then fail (each try is a counted call).
  const ask = async (): Promise<Record<string, unknown> | null> => {
    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await guarded({ kv, env }, () => client.beta.messages.create({
        model: env.JOURNAL_VISION_MODEL?.trim() || VISION_MODEL_DEFAULT,
        max_tokens: 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low", format: { type: "json_schema", schema: FIELDS_SCHEMA } },
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: mediaType as "image/png", data: Buffer.from(image).toString("base64") } },
              { type: "text", text: VISION_PROMPT },
            ],
          },
        ],
      }));
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) throw new Error("Claude API: rate limited, try again in a minute");
      if (e instanceof Anthropic.APIError) throw new Error(`Claude API: ${`${e.status ?? ""} ${e.message}`.trim()}`);
      throw e;
    }
    if (msg.stop_reason === "refusal") throw new Error(`Claude declined to read this image (${msg.stop_details?.category ?? "unspecified"})`);
    if (msg.stop_reason === "max_tokens") throw new Error("Claude ran out of room reading the screenshot");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    try {
      const fields = JSON.parse(text);
      return fields && typeof fields === "object" ? (fields as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const fields = (await ask()) ?? (await ask());
  if (!fields) throw new Error("Claude returned no fields");
  return cleanFields(fields);
}

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
export function cleanFields(i: Record<string, unknown>): ReadFields {
  const pick = <T extends string>(v: unknown, ok: readonly T[]) => (ok.includes(v as T) ? (v as T) : null);
  const pair = typeof i.pair === "string" ? i.pair.toUpperCase().replace(/[-/]?(USDT|USDC|USD|PERP)$/, "").replace(/[^A-Z0-9]/g, "") || null : null;
  return {
    firm: pick(i.firm, ["breakout", "propr"] as const),
    pair,
    side: pick(i.side, ["long", "short"] as const),
    entry: num(i.entry),
    stop: num(i.stop),
    target: num(i.target),
    size_units: num(i.size_units),
    size_usd: num(i.size_usd),
    leverage: num(i.leverage),
    status: pick(i.status, ["open", "pending", "closed"] as const),
    exit: num(i.exit),
    pnl_usd: num(i.pnl_usd),
    notes: typeof i.notes === "string" ? i.notes.slice(0, 200) : "",
  };
}
