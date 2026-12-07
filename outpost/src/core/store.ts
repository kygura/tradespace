import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AppRec,
  BucketRec,
  DatabaseRec,
  EmailRec,
  ExecutionRec,
  JobRec,
  JobRunRec,
  ServerRec,
  ServiceRec,
  UploadRec,
  WorkspaceRec,
} from "./types.ts";

/** Everything the daemon knows, in one JSON file. Small (metadata only); blobs live on disk beside it. */
export interface State {
  version: 1;
  servers: Record<string, ServerRec>;
  services: Record<string, ServiceRec>;
  apps: Record<string, AppRec>;
  workspaces: Record<string, WorkspaceRec>;
  buckets: Record<string, BucketRec>;
  databases: Record<string, DatabaseRec>;
  jobs: Record<string, JobRec>;
  jobRuns: Record<string, JobRunRec>;
  uploads: Record<string, UploadRec>;
  emails: Record<string, EmailRec>;
  executions: Record<string, ExecutionRec>;
  /** Ports handed out, so a restart never reuses one a live service holds. */
  ports: Record<string, number>;
}

export type Collection = Exclude<keyof State, "version" | "ports">;

export function emptyState(): State {
  return {
    version: 1,
    servers: {},
    services: {},
    apps: {},
    workspaces: {},
    buckets: {},
    databases: {},
    jobs: {},
    jobRuns: {},
    uploads: {},
    emails: {},
    executions: {},
    ports: {},
  };
}

/**
 * JSON-file store. Reads are in memory; writes are coalesced and land atomically (tmp + rename), so a crash leaves
 * either the old or the new file, never half of one.
 */
export class Store {
  state: State;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private file: string | null) {
    this.state = emptyState();
    if (file && existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      this.state = { ...emptyState(), ...raw, version: 1 };
    }
  }

  all<C extends Collection>(c: C): State[C][string][] {
    return Object.values(this.state[c]) as State[C][string][];
  }

  get<C extends Collection>(c: C, id: string): State[C][string] | undefined {
    return this.state[c][id] as State[C][string] | undefined;
  }

  /** By id, or by `name` when the record has one (the most recent match wins, as with Ample's name lookups). */
  find<C extends Collection>(c: C, idOrName: string): State[C][string] | undefined {
    const byId = this.get(c, idOrName);
    if (byId) return byId;
    const hits = this.all(c).filter((r) => (r as { name?: string }).name === idOrName);
    return hits.sort((a, b) => String((b as { created_at?: string }).created_at).localeCompare(String((a as { created_at?: string }).created_at)))[0];
  }

  put<C extends Collection>(c: C, rec: State[C][string] & { id: string }): State[C][string] {
    (this.state[c] as Record<string, unknown>)[rec.id] = rec;
    this.save();
    return rec;
  }

  patch<C extends Collection>(c: C, id: string, p: Partial<State[C][string]>): State[C][string] {
    const cur = this.state[c][id];
    if (!cur) throw new Error(`${c}/${id} missing`);
    const next = { ...cur, ...p, updated_at: new Date().toISOString() };
    (this.state[c] as Record<string, unknown>)[id] = next;
    this.save();
    return next as State[C][string];
  }

  delete(c: Collection, id: string): void {
    delete (this.state[c] as Record<string, unknown>)[id];
    this.save();
  }

  save(): void {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 50);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    renameSync(tmp, this.file);
  }
}
