// Per-instance secrets for trial/compose.yaml, printed to stdout as env lines.
// The caller writes them only into the instance's runtime environment; nothing is stored here.
import { fileURLToPath } from "node:url";
import { generateSecrets } from "../scripts/generate-env.mjs";

// The trial runs Weldall, the model relay and artifacts: no Dex, no demo services.
const TRIAL_SECRETS = /^(POSTGRES_PASSWORD|REDIS_PASSWORD|BETTER_AUTH_SECRET|DEMO_GROUP_PROVIDER_TOKEN|WELDALL_.+|LLM_SIGNING_.+|ARTIFACTS_.+)$/;

export function generateTrialSecrets() {
  return Object.fromEntries(Object.entries(generateSecrets()).filter(([name]) => TRIAL_SECRETS.test(name)));
}

// Single-quoted env lines; no generated value contains a quote or a newline.
if (process.argv[1] === fileURLToPath(import.meta.url))
  for (const [name, value] of Object.entries(generateTrialSecrets())) process.stdout.write(`${name}='${value}'\n`);
