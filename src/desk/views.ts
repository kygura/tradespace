// The two views and the charts each one covers (docs/setups.md). A setup's view is always worked out from its chart. Read
// by the server and the page, so nothing else is loaded here.
import type { Timeframe } from "../timeframe.ts";
import type { Frame } from "./frames.ts";

export const VIEW_CHARTS: Record<Frame, readonly Timeframe[]> = { htf: ["1w", "1d", "4h"], ltf: ["1h", "15m"] };
export const viewOfChart = (tf: Timeframe | null | undefined): Frame | null => (tf ? ((Object.keys(VIEW_CHARTS) as Frame[]).find((f) => VIEW_CHARTS[f].includes(tf)) ?? null) : null);
