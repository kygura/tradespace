/**
 * Every tool answers one envelope, the same shape Ample's tools use, so a model that learned one reads the other:
 *   { status: "ok", ...data }
 *   { status: "running", execution_id }                  still working; call execution_get
 *   { status: "needs_input", error: { code, message, details } }  fix arguments / answer questions
 *   { status: "needs_person", error: { ..., details: { plan_limit: { tell_person } } } }  a limit only the owner lifts
 *   { status: "failed", error: { code, message, details } }
 */
export type Status = "ok" | "running" | "needs_input" | "needs_person" | "failed";

export interface ToolError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type Envelope = { status: Status; execution_id?: string; error?: ToolError } & Record<string, unknown>;

/** Throw from a handler to answer a non-ok status with a named cause. */
export class OutpostError extends Error {
  constructor(
    public status: Exclude<Status, "ok" | "running">,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const fail = (code: string, message: string, details?: Record<string, unknown>) =>
  new OutpostError("failed", code, message, details);
export const needsInput = (code: string, message: string, details?: Record<string, unknown>) =>
  new OutpostError("needs_input", code, message, details);
export const notFound = (what: string, id: string) => new OutpostError("needs_input", "not_found", `No ${what} named or with id "${id}".`);
export const limit = (message: string, tell_person: string) =>
  new OutpostError("needs_person", "limit", message, { plan_limit: { tell_person } });

export function toEnvelope(e: unknown): Envelope {
  if (e instanceof OutpostError) {
    return { status: e.status, error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { status: "failed", error: { code: "internal", message } };
}
