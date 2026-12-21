// Picking the binding limit when several paths limit the same thing.
export type Candidate = { source: string; value: number };

const clean = (c: Array<{ source: string; value: number | null | undefined }>): Candidate[] =>
  c.filter((x): x is Candidate => typeof x.value === "number" && Number.isFinite(x.value));

export type Tight = { value: number; source: string; all: Candidate[] };

/** The tightest of several limits: the smallest for a cap ("min"), the largest for a floor or a buffer ("max").
 * Ties go to the first listed. Null when no source sets one. */
export function tightest(kind: "min" | "max", c: Array<{ source: string; value: number | null | undefined }>): Tight | null {
  const all = clean(c);
  if (!all.length) return null;
  let best = all[0]!;
  for (const x of all) if (kind === "min" ? x.value < best.value : x.value > best.value) best = x;
  return { value: best.value, source: best.source, all };
}

/** "exec 3 won (also desk 5, api 5)" for a check's detail. */
export function wonBy(t: Tight, fmt: (v: number) => string = (v) => String(+v.toPrecision(6))): string {
  const others = t.all.filter((x) => x !== t.all.find((y) => y.source === t.source && y.value === t.value));
  return `${t.source} ${fmt(t.value)} won${others.length ? ` (also ${others.map((x) => `${x.source} ${fmt(x.value)}`).join(", ")})` : ""}`;
}
