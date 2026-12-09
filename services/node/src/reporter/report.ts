import postgres, { type Sql } from "postgres";
import { required } from "../shared/config.js";
import { TOKENS } from "../llm/limits.js";

/** Product events of one trial instance. Only names and counts leave it: no content, no people. */
export type TrialEvent =
  | "weldall_trial_first_login"
  | "weldall_trial_second_user"
  | "weldall_trial_first_model_call"
  | "weldall_trial_connector_connected"
  | "weldall_trial_desktop_connected";

/** What the instance has done so far. `users` counts people who signed in at least once. */
export type Usage = { users: number; connectorType: string | null; desktop: boolean; tokens: number };

export type ReporterConfig = { apiKey: string; host: string; trialId: string };

export interface Store {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export type Send = (event: TrialEvent, properties: Record<string, string | number>) => Promise<boolean>;

/** Without POSTHOG_API_KEY there is no reporter; with it, the other two are required. */
export function readReporterConfig(env: NodeJS.ProcessEnv = process.env): ReporterConfig | undefined {
  const apiKey = env.POSTHOG_API_KEY?.trim();
  if (!apiKey) return undefined;
  return { apiKey, host: required(env, "POSTHOG_HOST").replace(/\/+$/, ""), trialId: required(env, "TRIAL_ID") };
}

/**
 * Read-only. The installation creates the first admin's User row before anyone signs in, so
 * logins count by Account rows, which Weldall writes on a person's first OIDC login.
 */
export async function readUsage(sql: Sql, store: Store): Promise<Usage> {
  const [row] = await sql<{ users: number; connector_type: string | null; desktop: boolean }[]>`
    SELECT
      (SELECT count(DISTINCT "userId")::int FROM "Account") AS users,
      (SELECT c."providerType" FROM "Connection" n JOIN "Connector" c ON c."id" = n."connectorId"
        ORDER BY n."createdAt" LIMIT 1) AS connector_type,
      EXISTS (SELECT 1 FROM "OAuthDeviceRefreshBinding") AS desktop`;
  return { users: row!.users, connectorType: row!.connector_type, desktop: row!.desktop, tokens: Number((await store.get(TOKENS)) ?? 0) };
}

export function dueEvents(usage: Usage): [TrialEvent, Record<string, string | number>][] {
  const due: [TrialEvent, Record<string, string | number>][] = [];
  if (usage.users >= 1) due.push(["weldall_trial_first_login", { users: usage.users }]);
  if (usage.users >= 2) due.push(["weldall_trial_second_user", { users: usage.users }]);
  if (usage.tokens > 0) due.push(["weldall_trial_first_model_call", {}]);
  if (usage.connectorType) due.push(["weldall_trial_connector_connected", { connector_type: usage.connectorType }]);
  if (usage.desktop) due.push(["weldall_trial_desktop_connected", {}]);
  return due;
}

/** Sends each due event once; one that failed is sent again next round. */
export async function report(usage: Usage, store: Store, send: Send) {
  for (const [event, properties] of dueEvents(usage)) {
    const key = `reporter:sent:${event}`;
    if (await store.get(key)) continue;
    if (await send(event, properties)) await store.set(key, new Date().toISOString());
  }
}

/** Same request as the control app's events: one distinct id per trial, no person profile. */
export function posthogSender(config: ReporterConfig, fetchFn = fetch): Send {
  return async (event, properties) => {
    try {
      const response = await fetchFn(`${config.host}/i/v0/e/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: config.apiKey,
          event,
          distinct_id: `weldall-trial:${config.trialId}`,
          properties: { $process_person_profile: false, trial_id: config.trialId, ...properties },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) console.error(`[reporter] ${event} failed with ${response.status}`);
      return response.ok;
    } catch (error) {
      console.error(`[reporter] ${event} failed: ${(error as Error).name}`);
      return false;
    }
  };
}

/** Checks now and every five minutes; returns the function that stops it. */
export function startReporter(config: ReporterConfig, postgresUrl: string, store: Store) {
  // A read-only session: the reporter cannot change Weldall's data even by mistake.
  const sql = postgres(postgresUrl, { max: 1, connection: { application_name: "trial-reporter", default_transaction_read_only: true } });
  const send = posthogSender(config);
  let timer: NodeJS.Timeout;
  const round = () =>
    readUsage(sql, store)
      .then((usage) => report(usage, store, send))
      .catch((error) => console.error(`[reporter] round failed: ${error.code ?? error.name}`))
      .finally(() => void (timer = setTimeout(round, 5 * 60_000)));
  void round();
  return (done: () => void) => {
    clearTimeout(timer);
    void sql.end({ timeout: 2 }).finally(done);
  };
}
