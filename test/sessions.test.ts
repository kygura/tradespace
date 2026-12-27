import { describe, expect, test } from "bun:test";
import { clockLines, inSessionWindow, localDate, openVenues, rel, sessionClock, sessionEdges, span, VENUES, zonedToUtc } from "../src/intel/sessions.ts";

const T = (iso: string) => Date.parse(iso);
const at = (id: string, from: string, to: string) =>
  sessionEdges(T(from), T(to))
    .filter((e) => e.id === id)
    .map((e) => new Date(e.t).toISOString().slice(0, 16) + "Z");

describe("session edges in UTC, daylight saving per region", () => {
  test("NYSE open: 14:30Z in winter, 13:30Z from the US spring change (Sun 2026-03-08)", () => {
    expect(at("nyse-open", "2026-03-06T00:00Z", "2026-03-06T23:59Z")).toEqual(["2026-03-06T14:30Z"]);
    expect(at("nyse-open", "2026-03-09T00:00Z", "2026-03-09T23:59Z")).toEqual(["2026-03-09T13:30Z"]);
  });

  test("the weeks the US and UK clocks disagree: London 08:00Z while NYSE is already at 13:30Z", () => {
    // US summer time from Mar 8, UK only from Mar 29 2026.
    expect(at("london-open", "2026-03-16T00:00Z", "2026-03-16T23:59Z")).toEqual(["2026-03-16T08:00Z"]);
    expect(at("nyse-open", "2026-03-16T00:00Z", "2026-03-16T23:59Z")).toEqual(["2026-03-16T13:30Z"]);
    expect(at("london-open", "2026-03-30T00:00Z", "2026-03-30T23:59Z")).toEqual(["2026-03-30T07:00Z"]);
    // Autumn: UK back to GMT on Oct 25, the US on Nov 1.
    expect(at("london-open", "2026-10-26T00:00Z", "2026-10-26T23:59Z")).toEqual(["2026-10-26T08:00Z"]);
    expect(at("nyse-open", "2026-10-26T00:00Z", "2026-10-26T23:59Z")).toEqual(["2026-10-26T13:30Z"]);
    expect(at("nyse-open", "2026-11-02T00:00Z", "2026-11-02T23:59Z")).toEqual(["2026-11-02T14:30Z"]);
    expect(at("nyse-close", "2026-11-02T00:00Z", "2026-11-02T23:59Z")).toEqual(["2026-11-02T21:00Z"]);
  });

  test("Frankfurt follows the EU change; Asia has no daylight saving", () => {
    expect(at("frankfurt-close", "2026-07-06T00:00Z", "2026-07-06T23:59Z")).toEqual(["2026-07-06T15:30Z"]);
    expect(at("frankfurt-close", "2026-12-07T00:00Z", "2026-12-07T23:59Z")).toEqual(["2026-12-07T16:30Z"]);
    for (const d of ["2026-01-05", "2026-07-06"]) {
      expect(at("tokyo-open", `${d}T00:00Z`, `${d}T23:59Z`)).toEqual([`${d}T00:00Z`]);
      expect(at("hongkong-open", `${d}T00:00Z`, `${d}T23:59Z`)).toEqual([`${d}T01:30Z`]);
      expect(at("shanghai-close", `${d}T00:00Z`, `${d}T23:59Z`)).toEqual([`${d}T07:00Z`]);
    }
  });

  test("CME: Sunday 17:00 CT weekly open, Friday 16:00 CT weekly close, across the US change", () => {
    expect(at("cme-open", "2026-02-28T00:00Z", "2026-03-02T00:00Z")).toEqual(["2026-03-01T23:00Z"]);
    // The clocks change at 02:00 that very Sunday: the 17:00 open is already CDT.
    expect(at("cme-open", "2026-03-07T00:00Z", "2026-03-09T00:00Z")).toEqual(["2026-03-08T22:00Z"]);
    expect(at("cme-close", "2026-12-01T00:00Z", "2026-12-07T00:00Z")).toEqual(["2026-12-04T22:00Z"]);
    expect(at("cme-open", "2026-12-01T00:00Z", "2026-12-05T00:00Z")).toEqual([]);
  });

  test("weekends have no cash edges", () => {
    const e = sessionEdges(T("2026-12-05T00:00Z"), T("2026-12-06T21:00Z"));
    expect(e).toEqual([]);
  });

  test("holidays drop the day, early closes move the close", () => {
    expect(at("nyse-open", "2026-11-26T00:00Z", "2026-11-26T23:59Z")).toEqual([]); // Thanksgiving
    expect(at("nyse-close", "2026-11-27T00:00Z", "2026-11-27T23:59Z")).toEqual(["2026-11-27T18:00Z"]); // 13:00 ET
    expect(sessionEdges(T("2026-11-27T00:00Z"), T("2026-11-27T23:59Z")).find((e) => e.id === "nyse-close")?.early).toBe(true);
    expect(at("london-open", "2026-12-28T00:00Z", "2026-12-28T23:59Z")).toEqual([]); // Boxing Day observed
    expect(at("tokyo-open", "2026-12-31T00:00Z", "2026-12-31T23:59Z")).toEqual([]);
  });

  test("Shanghai's 2027 closures, as the exchange published them on 2026-12-23", () => {
    const opens = new Set(at("shanghai-open", "2027-01-01T00:00Z", "2027-12-31T23:59Z").map((t) => t.slice(0, 10)));
    const closed: string[] = [];
    for (let t = T("2027-01-01T00:00Z"); t <= T("2027-12-31T00:00Z"); t += 86_400_000) {
      const d = new Date(t);
      if (d.getUTCDay() % 6 && !opens.has(d.toISOString().slice(0, 10))) closed.push(d.toISOString().slice(5, 10));
    }
    expect(closed).toEqual(["01-01", "02-05", "02-08", "02-09", "02-10", "02-11", "02-12", "04-05", "05-03", "05-04", "05-05", "06-09", "09-15", "10-01", "10-04", "10-05", "10-06", "10-07"]);
  });

  // On today's clock on purpose: it goes red 60 days before a list ends, and adding the next year turns it green.
  const runsOut = (now: number) => VENUES.filter((v) => v.holidays && !(Date.parse(v.listed?.through ?? "") - now > 60 * 86_400_000)).map((v) => `${v.name} ends ${v.listed?.through ?? "with no date"}`);
  test("no venue's holiday list runs out within 60 days: add the next year from the exchange's calendar", () => {
    expect(runsOut(Date.now())).toEqual([]);
  });
  test("and that check does fail when one is about to, and no closure sits past the end a list claims", () => {
    expect(runsOut(T("2027-11-02T00:00Z"))).toHaveLength(VENUES.filter((v) => v.holidays).length);
    expect(VENUES.filter((v) => v.holidays?.some((d) => d > v.listed!.through))).toEqual([]);
  });

  test("zonedToUtc and localDate around a clock change", () => {
    expect(new Date(zonedToUtc(2026, 3, 8, 1, 30, "America/New_York")).toISOString()).toBe("2026-03-08T06:30:00.000Z");
    expect(new Date(zonedToUtc(2026, 3, 8, 3, 30, "America/New_York")).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    // 02:30 does not exist that night: it resolves to the instant an hour earlier.
    expect(new Date(zonedToUtc(2026, 3, 8, 2, 30, "America/New_York")).toISOString()).toBe("2026-03-08T06:30:00.000Z");
    expect(localDate(T("2026-12-03T23:30Z"), "Asia/Tokyo")).toBe("2026-12-04");
    expect(localDate(T("2026-12-04T02:00Z"), "America/New_York")).toBe("2026-12-03");
  });
});

describe("the clock", () => {
  test("labels: 'US open (NYSE) in 25m'", () => {
    const c = sessionClock(T("2026-12-03T14:05Z"), { next: 3 });
    expect(c.active).toEqual([]);
    expect(c.next[0]!.text).toBe("US open (NYSE) in 25m");
    expect(clockLines(c)[0]).toBe("in window: none (off-session)");
  });

  test("window: 15m before to 60m after the edge, pre then post", () => {
    const pre = sessionClock(T("2026-12-03T14:20Z")).active.find((e) => e.id === "nyse-open")!;
    expect(pre.phase).toBe("pre");
    expect(pre.text).toBe("US open (NYSE) in 10m");
    expect(new Date(pre.from).toISOString()).toBe("2026-12-03T14:15:00.000Z");
    expect(sessionClock(T("2026-12-03T15:00Z")).active.find((e) => e.id === "nyse-open")!.phase).toBe("post");
    expect(sessionClock(T("2026-12-03T15:30Z")).active.find((e) => e.id === "nyse-open")).toBeUndefined();
    expect(sessionClock(T("2026-12-03T14:14Z")).active.find((e) => e.id === "nyse-open")).toBeUndefined();
    expect(sessionClock(T("2026-12-03T06:40Z")).active.map((e) => e.text)).toContain("Asia close (Tokyo) 10m ago");
  });

  test("the window is configurable", () => {
    const c = sessionClock(T("2026-12-03T14:00Z"), { window: { beforeMin: 45, afterMin: 10 } });
    expect(c.active.map((e) => e.id)).toContain("nyse-open");
    expect(sessionClock(T("2026-12-03T14:45Z"), { window: { beforeMin: 45, afterMin: 10 } }).active.map((e) => e.id)).not.toContain("nyse-open");
  });

  test("weekend: no cash venue open; CME stays open through Friday and reopens Sunday", () => {
    const sat = sessionClock(T("2026-12-05T12:00Z"));
    expect(sat.weekend).toBe(true);
    expect(sat.open).toEqual([]);
    expect(sat.next[0]!.text).toBe("US weekly open (CME) in 35h00m");
    expect(openVenues(T("2026-12-04T21:30Z"))).toEqual(["cme"]);
    expect(openVenues(T("2026-12-04T22:30Z"))).toEqual([]);
    expect(openVenues(T("2026-12-06T23:30Z"))).toEqual(["cme"]);
    expect(sessionClock(T("2026-12-06T22:30Z")).weekend).toBe(false); // Tokyo opens within 12 hours
    expect(openVenues(T("2026-12-03T14:45Z"))).toEqual(["frankfurt", "london", "nyse", "cme"]);
  });

  test("inSessionWindow, span and rel", () => {
    const edges = sessionEdges(T("2026-12-03T00:00Z"), T("2026-12-04T00:00Z"));
    expect(inSessionWindow(T("2026-12-03T14:20Z"), edges)?.id).toBe("nyse-open");
    expect(inSessionWindow(T("2026-12-03T11:00Z"), edges)).toBeNull();
    expect(inSessionWindow(T("2026-12-03T14:20Z"), edges, undefined, new Set(["tokyo-open"]))).toBeNull();
    expect(span(125 * 60_000)).toBe("2h05m");
    expect(span(3 * 86_400_000)).toBe("3d0h");
    expect(rel(T("2026-12-03T14:00Z"), T("2026-12-03T14:00:10Z"))).toBe("now");
  });
});
