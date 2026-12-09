import assert from "node:assert/strict";
import { test } from "node:test";
import { dueEvents, posthogSender, readReporterConfig, report, type Usage } from "../src/reporter/report.js";

const API_KEY = "phc_test-key-never-leak";
const config = { apiKey: API_KEY, host: "https://eu.i.posthog.com", trialId: "trial-1" };
const nothing: Usage = { users: 0, connectorType: null, desktop: false, tokens: 0 };
const everything: Usage = { users: 3, connectorType: "atlassian", desktop: true, tokens: 120 };

function memoryStore() {
  const data = new Map<string, string>();
  return { data, get: async (key: string) => data.get(key) ?? null, set: async (key: string, value: string) => data.set(key, value) };
}

test("config: no API key disables the reporter; with it, host and trial id are required", () => {
  assert.equal(readReporterConfig({}), undefined);
  assert.equal(readReporterConfig({ POSTHOG_API_KEY: " ", POSTHOG_HOST: "https://eu.i.posthog.com" }), undefined);
  assert.throws(() => readReporterConfig({ POSTHOG_API_KEY: API_KEY, TRIAL_ID: "t" }), (error: Error) =>
    error.message === "POSTHOG_HOST is required" && !error.message.includes(API_KEY));
  assert.throws(() => readReporterConfig({ POSTHOG_API_KEY: API_KEY, POSTHOG_HOST: "https://h" }), /TRIAL_ID is required/);
  assert.deepEqual(readReporterConfig({ POSTHOG_API_KEY: API_KEY, POSTHOG_HOST: "https://eu.i.posthog.com/", TRIAL_ID: "trial-1" }), config);
});

test("due events follow what the instance has done", () => {
  assert.deepEqual(dueEvents(nothing), []);
  assert.deepEqual(dueEvents({ ...nothing, users: 1 }), [["weldall_trial_first_login", { users: 1 }]]);
  assert.deepEqual(dueEvents(everything), [
    ["weldall_trial_first_login", { users: 3 }],
    ["weldall_trial_second_user", { users: 3 }],
    ["weldall_trial_first_model_call", {}],
    ["weldall_trial_connector_connected", { connector_type: "atlassian" }],
    ["weldall_trial_desktop_connected", {}],
  ]);
});

test("each event is sent once; a failed one again next round", async () => {
  const store = memoryStore();
  const sent: string[] = [];
  let failing = "weldall_trial_desktop_connected";
  const send = async (event: string) => {
    sent.push(event);
    return event !== failing;
  };
  await report({ ...nothing, users: 1 }, store, send);
  await report(everything, store, send);
  failing = "";
  await report(everything, store, send);
  await report(everything, store, send);
  assert.deepEqual(sent, [
    "weldall_trial_first_login",
    "weldall_trial_second_user",
    "weldall_trial_first_model_call",
    "weldall_trial_connector_connected",
    "weldall_trial_desktop_connected",
    "weldall_trial_desktop_connected",
  ]);
  assert.equal(store.data.size, 5);
});

test("PostHog request: the trial's distinct id, no person profile, only the event's own properties", async () => {
  const requests: { url: string; body: any }[] = [];
  const logs: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logs.push(args.join(" "));
  try {
    let status = 200;
    const fetchFn = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status });
    }) as typeof fetch;
    const send = posthogSender(config, fetchFn);
    assert.equal(await send("weldall_trial_connector_connected", { connector_type: "atlassian" }), true);
    status = 500;
    assert.equal(await send("weldall_trial_first_model_call", {}), false);
    assert.equal(await posthogSender(config, (async () => { throw new Error(API_KEY); }) as typeof fetch)("weldall_trial_first_login", { users: 1 }), false);
  } finally {
    console.error = error;
  }
  assert.equal(requests[0]!.url, "https://eu.i.posthog.com/i/v0/e/");
  assert.deepEqual(requests[0]!.body, {
    api_key: API_KEY,
    event: "weldall_trial_connector_connected",
    distinct_id: "weldall-trial:trial-1",
    properties: { $process_person_profile: false, trial_id: "trial-1", connector_type: "atlassian" },
  });
  assert.deepEqual(logs, ["[reporter] weldall_trial_first_model_call failed with 500", "[reporter] weldall_trial_first_login failed: Error"]);
});
