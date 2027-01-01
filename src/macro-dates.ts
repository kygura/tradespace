// The US macro release calendar: FOMC decisions, CPI and NFP, with their release times. Split from macro.ts so the
// watch, whose image installs no packages, can read it (src/intel/events.ts); macro.ts re-exports all of it.

export type MacroKind = "fomc" | "cpi" | "nfp";
/** Decision and release days (US Eastern dates). CHECK EVERY YEAR: agencies revise them (the 2025 shutdown moved BLS releases). */
export const MACRO_DATES: Record<MacroKind, string[]> = {
  // Second day of each two-day meeting, from the Fed's published schedule (2027 is tentative there).
  fomc: ["2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09", "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-12-08"],
  cpi: ["2026-01-13", "2026-02-13", "2026-03-11", "2026-04-10", "2026-05-12", "2026-06-10", "2026-07-14", "2026-08-12", "2026-09-11", "2026-10-14", "2026-11-10", "2026-12-10", "2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10", "2027-07-14", "2027-08-11", "2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10"],
  nfp: ["2026-01-09", "2026-02-11", "2026-03-06", "2026-04-03", "2026-05-08", "2026-06-05", "2026-07-02", "2026-08-07", "2026-09-04", "2026-10-02", "2026-11-06", "2026-12-04", "2027-01-08", "2027-02-05", "2027-03-05", "2027-04-02", "2027-05-07", "2027-06-04", "2027-07-02", "2027-08-06", "2027-09-03", "2027-10-08", "2027-11-05", "2027-12-03"],
};
/** The last day the lists above cover, as `listed.through` in src/intel/sessions.ts. Move it when the next year goes in. */
export const MACRO_LISTED = { through: "2027-12-31" };
/** Release time, US Eastern: FOMC statement 14:00, BLS 08:30. */
export const RELEASE_ET: Record<MacroKind, [number, number]> = { fomc: [14, 0], cpi: [8, 30], nfp: [8, 30] };

/** US daylight time: second Sunday of March to the first Sunday of November. */
function usDst(y: number, m: number, d: number): boolean {
  const nthSunday = (month: number, n: number) => {
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    return 1 + ((7 - first) % 7) + 7 * (n - 1);
  };
  if (m < 3 || m > 11) return false;
  if (m > 3 && m < 11) return true;
  return m === 3 ? d >= nthSunday(3, 2) : d < nthSunday(11, 1);
}

/** A US Eastern wall-clock time on `date` (YYYY-MM-DD) as a UTC ISO string. */
export function easternToUtc(date: string, hh: number, mm: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d, hh + (usDst(y, m, d) ? 4 : 5), mm)).toISOString();
}
