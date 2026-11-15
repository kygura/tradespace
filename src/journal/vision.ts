// Screenshot to trade fields. One call to Claude's Messages API with the image; a forced tool call returns the fields
// as JSON. The page only fills the form with them: he checks them and the gate runs before anything is logged.

export const VISION_MODEL_DEFAULT = "claude-sonnet-5-5";
const API = "https://api.anthropic.com/v1/messages";
const TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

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

const TOOL = {
  name: "record_position",
  description: "Record the one trade or position shown in the screenshot. Use null for anything the image does not show. Never guess a stop or target that is not visible.",
  input_schema: {
    type: "object",
    properties: {
      firm: { type: ["string", "null"], enum: ["breakout", "propr", null], description: "Prop firm whose dashboard this is, if recognisable." },
      pair: { type: ["string", "null"], description: "Base coin only, upper case, e.g. BTC, ETH, SOL, HYPE." },
      side: { type: ["string", "null"], enum: ["long", "short", null] },
      entry: { type: ["number", "null"], description: "Average entry price." },
      stop: { type: ["number", "null"], description: "Stop-loss trigger price, only if shown." },
      target: { type: ["number", "null"], description: "Take-profit price, only if shown." },
      size_units: { type: ["number", "null"], description: "Position size in coins." },
      size_usd: { type: ["number", "null"], description: "Position notional in USD." },
      leverage: { type: ["number", "null"] },
      status: { type: ["string", "null"], enum: ["open", "pending", "closed", null] },
      exit: { type: ["number", "null"], description: "Exit price if the trade is closed." },
      pnl_usd: { type: ["number", "null"], description: "Realized or unrealized P&L in USD as shown." },
      notes: { type: "string", description: "One short line on anything unclear, or empty." },
    },
    required: ["firm", "pair", "side", "entry", "stop", "target", "size_units", "size_usd", "leverage", "status", "exit", "pnl_usd", "notes"],
  },
};

export async function readScreenshot(image: Uint8Array, mediaType: string, env: Record<string, string | undefined>, fetchFn: typeof fetch = fetch): Promise<ReadFields> {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set on the server");
  if (!TYPES.has(mediaType)) throw new Error("Send a PNG, JPEG, WebP or GIF screenshot");
  if (image.byteLength > MAX_IMAGE_BYTES) throw new Error("Screenshot over 5 MB");
  const r = await fetchFn(API, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      model: env.JOURNAL_VISION_MODEL?.trim() || VISION_MODEL_DEFAULT,
      max_tokens: 800,
      tools: [TOOL],
      tool_choice: { type: "tool", name: TOOL.name },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: Buffer.from(image).toString("base64") } },
            {
              type: "text",
              text: "This is a screenshot from a crypto perps prop-firm dashboard (Breakout or Propr). Read the one position or order it shows and record it. Prices may use a comma or a dot as the thousands separator; return plain numbers.",
            },
          ],
        },
      ],
    }),
  });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg += ` ${((await r.json()) as { error?: { message?: string } }).error?.message ?? ""}`;
    } catch {}
    throw new Error(`Claude API: ${msg.trim()}`);
  }
  const body = (await r.json()) as { content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }> };
  const use = body.content?.find((c) => c.type === "tool_use" && c.name === TOOL.name);
  if (!use?.input) throw new Error("Claude returned no fields");
  return cleanFields(use.input);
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
