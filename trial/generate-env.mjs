// Per-instance secrets for trial/compose.yaml, printed to stdout as env lines.
// The caller writes them only into the instance's runtime environment; nothing is stored here.
import { fileURLToPath } from "node:url";
import { generateSecrets } from "../scripts/generate-env.mjs";

// Dex is not part of the trial stack.
const UNUSED = new Set(["DEX_CLIENT_SECRET"]);

export function generateTrialSecrets() {
  return Object.fromEntries(Object.entries(generateSecrets()).filter(([name]) => !UNUSED.has(name)));
}

// Single-quoted env lines; no generated value contains a quote or a newline.
if (process.argv[1] === fileURLToPath(import.meta.url))
  for (const [name, value] of Object.entries(generateTrialSecrets())) process.stdout.write(`${name}='${value}'\n`);
