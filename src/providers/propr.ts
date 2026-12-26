// Propr: one key reaches every active challenge and funded account of the person who made it.
import { discoverPropr } from "../desk/propr-accounts.ts";
import { ProprClient, ProprError, proprBaseUrl } from "../exec/propr.ts";
import { CheckError, type Provider } from "./types.ts";

export const propr: Provider = {
  id: "propr",
  name: "Propr",
  secret: "PROPR_API_KEY",
  recognise: (key) => /^pk_(live|test)_[A-Za-z0-9_-]{8,}$/.test(key),
  async check(key, d) {
    const client = new ProprClient(key, proprBaseUrl(d.env.PROPR_API_URL), d.fetch);
    try {
      const r = await discoverPropr(client, { env: d.env, now: d.now });
      return {
        accounts: [...r.accounts, ...r.exitOnly].map((a) => ({ id: a.id, label: a.label, balance: a.lastRead?.balance ?? null })),
        can: ["Read your Propr accounts, positions and orders", "Place and cancel orders on them"],
        notes: r.accounts.length + r.exitOnly.length ? r.notes : ["Propr lists no active challenge or funded account for this key.", ...r.notes],
      };
    } catch (e) {
      const status = e instanceof ProprError ? e.status : null;
      if (status === 401 || status === 403) throw new CheckError(`Propr refused this key. It may be revoked, or not copied in full.${key.startsWith("pk_test_") ? " It is a test key, and a live server needs a live one." : ""}`);
      if (status === 0) throw new CheckError("Propr did not answer. Try again in a minute.");
      throw new CheckError(`Propr could not check this key now${status ? ` (HTTP ${status})` : ""}. Try again in a minute.`);
    }
  },
  // Propr's developer page (read 26 Dec 2026): Settings, one key per person, full account access.
  steps: ["Open Propr’s settings and sign in.", "Generate the API key and copy it. It starts with pk_live_.", "Paste it here. Propr gives you one key at a time: a new one stops the old one, so paste it here right away."],
  link: "https://app.propr.xyz/settings",
};
