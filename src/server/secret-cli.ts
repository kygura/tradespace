// The owner stores one server secret from the server's own shell, read from stdin so it lands in no history or chat:
//   bun run secret ROUTINE_FALLBACK_API_KEY   (paste, Enter, Ctrl-D), then restart the server.
import { SECRET_NAMES, storeSecret, type SecretName } from "./secrets.ts";

const name = process.argv[2] as SecretName;
if (!SECRET_NAMES.includes(name)) throw new Error(`name one of ${SECRET_NAMES.join(", ")}`);
const value = (await Bun.stdin.text()).trim();
if (!value) throw new Error("nothing on stdin");
storeSecret(process.env, name, value);
console.log(`${name} saved. Restart the server to read it.`);
