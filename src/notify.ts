// ntfy push: one POST to a topic. Shared by the CLI and the desk's scheduled scan.
import type { Fetch } from "./http.ts";

type Env = Record<string, string | undefined>;

export async function notify(title: string, body: string, env: Env, fetchFn: Fetch = fetch): Promise<string> {
  const topic = env.NTFY_TOPIC?.trim();
  if (!topic) return "skipped (NTFY_TOPIC not set)";
  const server = (env.NTFY_SERVER?.trim() || "https://ntfy.sh").replace(/\/+$/, "");
  try {
    const r = await fetchFn(`${server}/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: { Title: title.replace(/[^\x20-\x7e]/g, "").slice(0, 200), Priority: "4", Tags: "chart_with_upwards_trend" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    return r.ok ? "sent" : `failed (${r.status})`;
  } catch (e) {
    return `failed (${e instanceof Error ? e.message : String(e)})`;
  }
}
