import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../core/config.ts";
import { paths } from "../core/config.ts";
import type { LogEntry, Logs } from "../core/context.ts";

const RING = 2000;
const ROTATE_BYTES = 10 * 1024 * 1024;
const MAX_LINE = 16 * 1024;

/**
 * Per-service logs: an in-memory ring of the last 2000 entries, and JSON lines appended to <home>/logs/<id>.log
 * (rotated to <id>.log.1 at 10 MB, one old file kept). tail() reads the ring, or the files after a daemon restart.
 */
export function createLogs(config: Config, opts: { ringSize?: number; rotateBytes?: number } = {}): Logs {
  const ringSize = opts.ringSize ?? RING;
  const rotateBytes = opts.rotateBytes ?? ROTATE_BYTES;
  const dir = paths(config).logs;
  const rings = new Map<string, LogEntry[]>();
  const sizes = new Map<string, number>();
  const subs = new Map<string, Set<(e: LogEntry) => void>>();
  const safe = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, "_");
  const file = (id: string) => join(dir, `${safe(id)}.log`);

  function write(id: string, e: LogEntry) {
    const f = file(id);
    const line = `${JSON.stringify(e)}\n`;
    try {
      let size = sizes.get(id);
      if (size === undefined) {
        mkdirSync(dir, { recursive: true });
        size = existsSync(f) ? statSync(f).size : 0;
      }
      if (size + line.length > rotateBytes && size > 0) {
        renameSync(f, `${f}.1`);
        size = 0;
      }
      appendFileSync(f, line);
      sizes.set(id, size + Buffer.byteLength(line));
    } catch {
      // Logging must never take a service down.
    }
  }

  function readFile(id: string): LogEntry[] {
    const out: LogEntry[] = [];
    for (const f of [`${file(id)}.1`, file(id)]) {
      if (!existsSync(f)) continue;
      for (const l of readFileSync(f, "utf8").split("\n")) {
        if (!l) continue;
        try {
          out.push(JSON.parse(l) as LogEntry);
        } catch {}
      }
    }
    return out;
  }

  return {
    append(serviceId, kind, stream, line) {
      const e: LogEntry = { ts: new Date().toISOString(), kind, stream, line: line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line };
      let ring = rings.get(serviceId);
      if (!ring) rings.set(serviceId, (ring = []));
      ring.push(e);
      if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
      write(serviceId, e);
      for (const cb of subs.get(serviceId) ?? []) {
        try {
          cb(e);
        } catch {}
      }
    },
    tail(serviceId, opts = {}) {
      const n = Math.max(0, opts.tail ?? 200);
      let all = rings.get(serviceId);
      if (!all?.length) all = readFile(serviceId);
      const hits = opts.kind ? all.filter((e) => e.kind === opts.kind) : all;
      return n === 0 ? [] : hits.slice(-n);
    },
    subscribe(serviceId, cb) {
      let set = subs.get(serviceId);
      if (!set) subs.set(serviceId, (set = new Set()));
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
  };
}
