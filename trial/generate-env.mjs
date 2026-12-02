// Per-instance secrets for trial/compose.yaml, printed to stdout as JSON (default) or env lines.
// The caller writes them only into the instance's runtime environment; nothing is stored here.
import { fileURLToPath } from "node:url";
import { generateSecrets } from "../scripts/generate-env.mjs";

// Dex is not part of the trial stack.
const UNUSED = new Set(["DEX_CLIENT_SECRET"]);

export function generateTrialSecrets() {
  return Object.fromEntries(Object.entries(generateSecrets()).filter(([name]) => !UNUSED.has(name)));
}

/** Single-quoted env lines; no generated value contains a quote or a newline. */
export function toEnv(values) {
  return Object.entries(values).map(([name, value]) => `${name}='${value}'\n`).join("");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && !["--json", "--env"].includes(args[0])))
    throw new Error("Usage: node trial/generate-env.mjs [--json | --env]");
  const values = generateTrialSecrets();
  process.stdout.write(args[0] === "--env" ? toEnv(values) : `${JSON.stringify(values, null, 2)}\n`);
}
