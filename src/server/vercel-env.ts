// Sets the Turso pair on the Vercel project from the owner setup page (src/server/setup-page.ts) and redeploys
// production so the functions read it. The Vercel token is typed on that page, used for these calls and dropped:
// never stored, logged or echoed. VERCEL_SETUP_PROJECT (the project id or name) and VERCEL_SETUP_TEAM (the team id)
// name the target; without the project this does nothing.
import type { Fetch } from "../http.ts";

type Env = Record<string, string | undefined>;
const API = "https://api.vercel.com";
const TIMEOUT_MS = 15_000;

export type VercelSync = { ok: true; redeployed: boolean; note: string } | { ok: false; note: string };

/** A short, value-free reason from a Vercel error body. */
const reason = async (r: Response) => {
  const j = (await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  return `${r.status}${j?.error?.code ? ` ${j.error.code}` : ""}`;
};

export async function setVercelTurso(env: Env, vercelToken: string, values: { url: string; token: string }, fetchFn: Fetch = fetch): Promise<VercelSync> {
  const project = env.VERCEL_SETUP_PROJECT?.trim();
  if (!project) return { ok: false, note: "no Vercel project is configured on the server" };
  const team = env.VERCEL_SETUP_TEAM?.trim();
  const q = (extra = "") => `?${team ? `teamId=${encodeURIComponent(team)}&` : ""}${extra}`;
  const headers = { authorization: `Bearer ${vercelToken}`, "content-type": "application/json" };
  const call = (path: string, init: RequestInit = {}) => fetchFn(`${API}${path}`, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });

  const set = await call(`/v10/projects/${encodeURIComponent(project)}/env${q("upsert=true")}`, {
    method: "POST",
    body: JSON.stringify([
      { key: "TURSO_DATABASE_URL", value: values.url, type: "encrypted", target: ["production"], comment: "Tradespace history (src/history/turso.ts)" },
      { key: "TURSO_AUTH_TOKEN", value: values.token, type: "sensitive", target: ["production"], comment: "Tradespace history (src/history/turso.ts)" },
    ]),
  }).catch((e: Error) => e);
  if (set instanceof Error) return { ok: false, note: `Vercel did not answer (${set.name})` };
  if (!set.ok) return { ok: false, note: `Vercel refused the settings (${await reason(set)})` };
  const body = (await set.json().catch(() => ({}))) as { failed?: Array<{ error?: { code?: string } }> };
  if (body.failed?.length) return { ok: false, note: `Vercel refused ${body.failed.length} setting(s) (${body.failed[0]?.error?.code ?? "error"})` };

  // Functions read env at deploy time: redeploy the newest ready production deployment.
  const list = await call(`/v6/deployments${q(`projectId=${encodeURIComponent(project)}&target=production&state=READY&limit=1`)}`).catch((e: Error) => e);
  if (list instanceof Error || !list.ok) return { ok: true, redeployed: false, note: "settings saved on Vercel; they apply from the next production deploy" };
  const latest = ((await list.json().catch(() => ({}))) as { deployments?: Array<{ uid?: string; name?: string }> }).deployments?.[0];
  if (!latest?.uid) return { ok: true, redeployed: false, note: "settings saved on Vercel; they apply from the next production deploy" };
  const re = await call(`/v13/deployments${q("forceNew=1")}`, { method: "POST", body: JSON.stringify({ name: latest.name ?? project, deploymentId: latest.uid, target: "production" }) }).catch((e: Error) => e);
  if (re instanceof Error || !re.ok) return { ok: true, redeployed: false, note: `settings saved on Vercel; the redeploy did not start (${re instanceof Error ? re.name : await reason(re)}), so they apply from the next production deploy` };
  return { ok: true, redeployed: true, note: "settings saved on Vercel and production is redeploying with them" };
}
