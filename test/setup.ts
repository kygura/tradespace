// bun test preload (bunfig.toml): the desk tests size against two hand-listed Breakout test accounts
// (test/fixtures/manual-accounts.json). The repo's own list, radar/manual-accounts.json, is empty.
import { join } from "node:path";

process.env.MANUAL_ACCOUNTS_PATH ??= join(import.meta.dir, "fixtures/manual-accounts.json");
