// One image, one service per container: `node dist/src/server.js contracts`.
import { serve } from "@hono/node-server";
import { createClient } from "redis";
import { createApp as contracts } from "./contracts/app.js";
import { createApp as crm } from "./crm/app.js";
import { createApp as llm, readLlmConfig } from "./llm/app.js";
import { createApp as praxis } from "./praxis/app.js";
import { readReporterConfig, startReporter } from "./reporter/report.js";
import { readConfig, required } from "./shared/config.js";
import { replayStore } from "./shared/replay.js";
import { createApp as tickets } from "./tickets/app.js";
import { createApp as wiki } from "./wiki/app.js";

const SERVICES = {
  contracts: { create: contracts, port: 3001 },
  crm: { create: crm, port: 8000 },
  tickets: { create: tickets, port: 3003 },
  wiki: { create: wiki, port: 3004 },
  praxis: { create: praxis, port: 3005 },
  llm: { port: 3006 },
} as const;

const name = process.argv[2] as keyof typeof SERVICES | "reporter";
// The trial's event reporter has no port. Without POSTHOG_API_KEY it idles: an exit would make
// `restart: unless-stopped` restart it in a loop.
const reporter = name === "reporter" ? readReporterConfig() : undefined;
if (name === "reporter" && !reporter) {
  console.log("Reporter disabled: POSTHOG_API_KEY is not set");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
  await new Promise(() => setInterval(() => {}, 2 ** 31 - 1));
}
if (!reporter && !Object.hasOwn(SERVICES, name)) throw new Error(`Usage: server.js ${Object.keys(SERVICES).join("|")}|reporter`);

const redis = createClient({
  url: required(process.env, "REDIS_URL"),
  disableOfflineQueue: true,
  commandOptions: { timeout: 3000 },
  socket: { connectTimeout: 3000 },
});
redis.on("error", () => console.error("Redis connection error"));
await redis.connect();
const close = reporter
  ? startReporter(reporter, required(process.env, "POSTGRES_URL"), redis)
  : startService(name as keyof typeof SERVICES);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () =>
    close(() => {
      redis.destroy();
      process.exit(0);
    }),
  );
}

function startService(name: keyof typeof SERVICES) {
  const service = SERVICES[name];
  // The model relay keeps keys and counters in Redis, so it gets the client itself.
  const app =
    "create" in service
      ? service.create(readConfig(name.toUpperCase()), replayStore(redis, name), () => redis.ping())
      : llm(readLlmConfig(), replayStore(redis, name), redis);
  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: service.port });
  return (done: () => void) => void server.close(done);
}
