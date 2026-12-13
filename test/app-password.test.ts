import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appPassword } from "../src/app-password.ts";

test("APP_PASSWORD, else its old name JOURNAL_PASSWORD, else none", () => {
  const a = randomUUID();
  const b = randomUUID();
  expect(appPassword({ APP_PASSWORD: a, JOURNAL_PASSWORD: b })).toBe(a);
  expect(appPassword({ JOURNAL_PASSWORD: ` ${b} ` })).toBe(b);
  expect(appPassword({ APP_PASSWORD: " ", JOURNAL_PASSWORD: b })).toBe(b);
  expect(appPassword({})).toBe("");
});
