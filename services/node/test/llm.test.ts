import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createDpopProof, generateEs256KeyPair, inMemory, issueAccessToken, signEs256 } from "@weldall/sdk";
import { createApp, readLlmConfig } from "../src/llm/app.js";

const ISSUER = "https://weldall.example.com";
const ORIGIN = "https://llm.weldall.example.com";
const UPSTREAM_KEY = "sk-upstream-test-key-never-leak";
const BOT_TOKEN = "123456:bot-token-never-leak";
const NOW = new Date("2026-12-02T10:05:30Z");
const DAY = "2026-12-02";
const MINUTE = "2026-12-02T10:05";

// Every console line written while the relay runs; checked for leaks at the end.
const logs: string[] = [];
const original = { log: console.log, error: console.error, warn: console.warn };
for (const level of ["log", "error", "warn"] as const)
  console[level] = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
const bodies: string[] = [];

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
let handler: Handler;
let seen: { path: string; headers: IncomingMessage["headers"]; body: Buffer }[] = [];
let upstreamUrl = "";
let upstreamHost = "";
const upstream = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    seen.push({ path: req.url ?? "", headers: req.headers, body });
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "deepseek-v4-flash" }, { id: "whisper-large-v3-turbo" }] });
    if (req.url?.startsWith("/bot")) return telegram(req, res, body);
    handler(req, res, body);
  });
});
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const completion = { id: "c1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "Hallo" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } };
const SSE = [
  'data: {"choices":[{"delta":{"content":"Hal"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
  'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n',
  "data: [DONE]\n\n",
];
const ok: Handler = (_req, res) => json(res, 200, completion);
const telegramOk: Handler = (_req, res) => json(res, 200, { ok: true });
let telegram: Handler = telegramOk;

before(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const { port } = upstream.address() as AddressInfo;
  upstreamHost = `127.0.0.1:${port}`;
  upstreamUrl = `http://${upstreamHost}/v1`;
});
after(() => {
  upstream.closeAllConnections();
  upstream.close();
  Object.assign(console, original);
});

function fakeRedis() {
  const values = new Map<string, string>();
  const ttl = new Map<string, number>();
  let broken = false;
  const guard = () => {
    if (broken) throw new Error("redis down");
  };
  return {
    values,
    ttl,
    breakDown: () => void (broken = true),
    async get(key: string) {
      guard();
      return values.get(key) ?? null;
    },
    async set(key: string, value: string, options: { EX: number; NX?: true }) {
      guard();
      if (options.NX && values.has(key)) return null;
      values.set(key, value);
      ttl.set(key, options.EX);
      return "OK";
    },
    // Like Redis: INCR keeps an existing expiry and creates a missing key without one.
    async incr(key: string) {
      guard();
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
    async incrBy(key: string, increment: number) {
      guard();
      const next = Number(values.get(key) ?? 0) + increment;
      values.set(key, String(next));
      return next;
    },
    async ping() {
      guard();
      return "PONG";
    },
  };
}

async function setup(overrides: { upstreamUrl?: string; upstreamModel?: string; idleTimeoutMs?: number; report?: boolean; tokenBudget?: number; tokenAccount?: number } = {}) {
  handler = ok;
  telegram = telegramOk;
  seen = [];
  const signing = await generateEs256KeyPair();
  const device = await generateEs256KeyPair();
  const redis = fakeRedis();
  const app = createApp(
    {
      issuer: ISSUER,
      origin: ORIGIN,
      signingKey: { kid: "test", ...signing },
      upstreamUrl: overrides.upstreamUrl ?? upstreamUrl,
      upstreamKey: UPSTREAM_KEY,
      upstreamModel: overrides.upstreamModel ?? "deepseek-v4-flash",
      limitAccount: 1000,
      limitDemo: 3000,
      maxTokens: 32768,
      tokenBudget: overrides.tokenBudget,
      tokenAccount: overrides.tokenAccount,
      ...(overrides.report === false ? {} : { report: { token: BOT_TOKEN, chat: "4711" } }),
    },
    inMemory({ suppressWarning: true }),
    redis,
    { now: () => NOW, connectTimeoutMs: 300, idleTimeoutMs: overrides.idleTimeoutMs ?? 300, telegramUrl: `http://${upstreamHost}` },
  );
  const keyRequest = (subject = "user-1", token = true) => launcher("POST", "/launcher/v1/weldall/key", "{}", subject, token);
  /** A request to the launcher path as a signed-in person, like the app sends it. */
  const launcher = async (method: string, path: string, body: string | undefined, subject = "user-1", token = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      const accessToken = await issueAccessToken({
        issuer: ORIGIN,
        subject,
        email: `${subject}@example.com`,
        resource: `${ORIGIN}/launcher/v1/weldall`,
        clientId: "weldall-cli-at-llm",
        scopes: ["llm-proxy:key"],
        jkt: device.jkt,
        kid: "test",
        privateJwk: signing.privateJwk,
      });
      headers.authorization = `DPoP ${accessToken}`;
      headers.dpop = await createDpopProof({ ...device, method, url: `${ORIGIN}${path}`, accessToken });
    }
    return app.fetch(new Request(`http://internal${path}`, { method, headers, body }));
  };
  const reportRoute = (method: "GET" | "POST", body?: unknown, subject = "user-1") =>
    launcher(method, "/launcher/v1/weldall/report", body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), subject);
  const mintKey = async (subject = "user-1") => ((await (await keyRequest(subject)).json()) as { api_key: string }).api_key;
  const post = (path: string, key: string, body: BodyInit, type = "application/json") =>
    app.fetch(new Request(`http://internal${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": type }, body, duplex: "half" } as RequestInit));
  const chat = (key: string, body: unknown = { model: "weldall-demo", messages: [{ role: "user", content: "Hi" }] }) =>
    post("/v1/chat/completions", key, typeof body === "string" ? body : JSON.stringify(body));
  return { app, redis, keyRequest, mintKey, post, chat, reportRoute };
}

/** Reads a response body and remembers it for the leak check. */
async function read(response: Response) {
  const text = await response.text();
  bodies.push(text);
  return text;
}
const lastSeen = () => JSON.parse(seen.at(-1)!.body.toString());
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
/** A multipart transcription body and its content type. */
async function recording() {
  const form = new FormData();
  form.set("model", "whisper-large-v3-turbo");
  form.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(form);
  return { raw: Buffer.from(await encoded.arrayBuffer()), type: encoded.headers.get("content-type")! };
}

test("POST /oauth/token is registered and answers an OAuth error without an assertion", async () => {
  const { app } = await setup();
  const response = await app.fetch(new Request("http://internal/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-dpop" }));
  assert.equal(response.status, 400);
  assert.ok((JSON.parse(await read(response)) as { error: string }).error);
});

test("key route: 401 without token; with token a wd_ key whose hash maps to the subject for 24 h", async () => {
  const { keyRequest, redis } = await setup();
  assert.equal((await keyRequest("user-1", false)).status, 401);
  const response = await keyRequest("user-1");
  assert.equal(response.status, 200);
  const { api_key } = JSON.parse(await read(response)) as { api_key: string };
  assert.match(api_key, /^wd_[A-Za-z0-9_-]{43}$/);
  assert.equal(redis.values.get(`llm:key:${sha(api_key)}`), "user-1");
  assert.equal(redis.ttl.get(`llm:key:${sha(api_key)}`), 86400);
  assert.equal([...redis.values.values()].includes(api_key), false);
  assert.equal([...redis.values.keys()].some((k) => k.includes(api_key)), false);
});

test("key route: a machine client with the scope gets 403, never a key", async () => {
  const { app, redis } = await setup();
  const weldall = await generateEs256KeyPair();
  const device = await generateEs256KeyPair();
  const realFetch = globalThis.fetch;
  // The relay discovers the issuer's keys to verify machine tokens.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`)
      return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
    if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json({ keys: [{ ...weldall.publicJwk, kid: "weldall-1" }] });
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const iat = Math.floor(Date.now() / 1000);
    const accessToken = await signEs256(
      {
        iss: ISSUER,
        sub: "machine:robot",
        aud: `${ORIGIN}/launcher/v1/weldall`,
        client_id: "robot",
        azp: "robot",
        identity_type: "machine",
        token_type: "machine",
        scope: "llm-proxy:key",
        cnf: { jkt: device.jkt },
        jti: "m-1",
        iat,
        exp: iat + 300,
      },
      { kid: "weldall-1", privateJwk: weldall.privateJwk, typ: "weldall-machine+jwt" },
    );
    const path = "/launcher/v1/weldall/key";
    const dpop = await createDpopProof({ ...device, method: "POST", url: `${ORIGIN}${path}`, accessToken });
    const response = await app.fetch(
      new Request(`http://internal${path}`, { method: "POST", headers: { authorization: `DPoP ${accessToken}`, dpop, "content-type": "application/json" }, body: "{}" }),
    );
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(await read(response)).error.code, "user_required");
    assert.equal([...redis.values.keys()].some((k) => k.startsWith("llm:key:")), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("chat: unknown or expired key 401 invalid_api_key, other model 404", async () => {
  const { chat, mintKey, redis } = await setup();
  const unknown = await chat("wd_unknown");
  assert.equal(unknown.status, 401);
  assert.equal(JSON.parse(await read(unknown)).error.code, "invalid_api_key");
  const key = await mintKey();
  redis.values.delete(`llm:key:${sha(key)}`); // what Redis does after 24 h
  assert.equal((await chat(key)).status, 401);
  const fresh = await mintKey();
  const other = await chat(fresh, { model: "gpt-4", messages: [] });
  assert.equal(other.status, 404);
  assert.equal(JSON.parse(await read(other)).error.code, "model_not_found");
  assert.equal(seen.length, 0);
});

test("chat: model replaced, max_tokens clamped to 32768, upstream key used", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey();
  const big = await chat(key, { model: "weldall-demo", messages: [], max_tokens: 100000 });
  assert.equal(big.status, 200);
  assert.deepEqual(JSON.parse(await read(big)), completion);
  assert.equal(lastSeen().max_tokens, 32768);
  assert.equal(lastSeen().model, "deepseek-v4-flash");
  assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
  await read(await chat(key, { model: "weldall-demo", messages: [] }));
  assert.equal(lastSeen().max_tokens, 32768);
  await read(await chat(key, { model: "weldall-demo", messages: [], max_tokens: 100 }));
  assert.equal(lastSeen().max_tokens, 100);
  await read(await chat(key, { model: "weldall-demo", messages: [], max_completion_tokens: 100000, n: 50 }));
  assert.equal(lastSeen().max_tokens, 32768);
  assert.equal(lastSeen().max_completion_tokens, undefined);
  assert.equal(lastSeen().n, undefined);
});

test("chat: only function tools; server-side tools are refused and never forwarded", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey();
  for (const tools of [[{ type: "web_search" }], [{ type: "mcp", server_url: "http://10.0.0.1/" }], { type: "function" }, [null]]) {
    const response = await chat(key, { model: "weldall-demo", messages: [], tools });
    assert.equal(response.status, 400, JSON.stringify(tools));
    await read(response);
  }
  assert.equal(seen.length, 0);
});

test("chat: only the OpenAI chat fields reach the upstream", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey();
  const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
  await read(
    await chat(key, {
      model: "weldall-demo",
      messages: [{ role: "user", content: "Hi" }],
      tools,
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      priority: -100,
      best_of: 20,
      min_tokens: 9000,
      ignore_eos: true,
      chat_template: "{{ evil }}",
      chat_template_kwargs: { thinking: true },
      prompt_logprobs: 20,
      some_future_field: 1,
    }),
  );
  assert.deepEqual(Object.keys(lastSeen()).sort(), ["max_tokens", "messages", "model", "stream", "stream_options", "temperature", "tool_choice", "tools"]);
  assert.deepEqual(lastSeen().tools, tools);
});

test("chat: only known content parts, media only as data: URI; anything else is refused with 400 and never forwarded", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey();
  const ask = (part: unknown) =>
    chat(key, {
      model: "weldall-demo",
      messages: [
        { role: "user", content: "Hallo" },
        { role: "tool", tool_call_id: "t1", content: [{ type: "text", text: "Was ist das?" }, part] },
      ],
    });
  const refused = [
    { type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/" } },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    { type: "image_url", image_url: { url: " data:image/png;base64,AAAA" } },
    { type: "image_url", image_url: "file:///etc/passwd" },
    { type: "image_url", image_url: {} },
    { type: "video_url", video_url: { url: "https://example.com/a.mp4" } },
    { type: "audio_url", audio_url: { url: "http://internal/a.wav" } },
    { image_url: "http://10.0.0.1/a.png" },
    { type: "input_image", image_url: "https://example.com/a.png" },
    { type: "image_url", image_url: { url: "https://example.com/a.png" }, uuid: "u1" },
    { type: "text", text: "Hi", image_url: { url: "data:image/png;base64,AAAA" } },
    { type: "text", text: "Hi", video_url: { url: "https://example.com/a.mp4" } },
    { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } },
    { type: "file", file: { file_id: "file-123" } },
    { type: "file", file: { file_data: "data:application/pdf;base64,AAAA", file_id: "file-123" } },
    { type: "file", file: { file_data: "https://example.com/a.pdf" } },
    { type: "toString" },
    { type: "text" },
    null,
  ];
  for (const part of refused) {
    const response = await ask(part);
    assert.equal(response.status, 400, JSON.stringify(part));
    const error = JSON.parse(await read(response)).error;
    assert.equal(error.type, "invalid_request_error");
    assert.equal(error.code, "invalid_content");
  }
  const object = await chat(key, { model: "weldall-demo", messages: [{ role: "user", content: { type: "image_url", image_url: { url: "http://10.0.0.1/" } } }] });
  assert.equal(object.status, 400);
  await read(object);
  assert.equal(seen.length, 0);
  const allowed = await ask({ type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ", detail: "auto" } });
  assert.equal(allowed.status, 200);
  await read(allowed);
  assert.equal(lastSeen().messages[1].content[1].image_url.url, "data:image/jpeg;base64,/9j/4AAQ");
  for (const part of [
    { type: "file", file: { filename: "q3.pdf", file_data: "data:application/pdf;base64,cGRm" } },
    { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } },
  ]) {
    const response = await ask(part);
    assert.equal(response.status, 200, JSON.stringify(part));
    await read(response);
  }
});

test("chat: request 1001 of an account and 3001 overall are refused, others still pass", async () => {
  const { chat, mintKey, redis } = await setup();
  const one = await mintKey("user-1");
  const two = await mintKey("user-2");
  await read(await chat(one));
  assert.equal(redis.values.get(`llm:day:${DAY}:user-1`), "1");
  assert.equal(redis.values.get(`llm:day:${DAY}`), "1");
  assert.equal(redis.values.get(`llm:min:${MINUTE}:user-1`), "1");
  assert.equal(redis.ttl.get(`llm:day:${DAY}:user-1`), 172800);
  assert.equal(redis.ttl.get(`llm:day:${DAY}`), 172800);
  assert.equal(redis.ttl.get(`llm:min:${MINUTE}:user-1`), 120);
  redis.values.set(`llm:day:${DAY}:user-1`, "1000");
  const refused = await chat(one);
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(await read(refused)).error.code, "rate_limit_exceeded");
  assert.equal((await chat(two)).status, 200);
  redis.values.set(`llm:day:${DAY}`, "3000");
  assert.equal((await chat(two)).status, 429);
  assert.ok(logs.some((l) => l.includes('"event":"limit"')));
});

test("chat: the 61st request of an account within a minute is refused", async () => {
  const { chat, mintKey, redis } = await setup();
  const one = await mintKey("user-1");
  const two = await mintKey("user-2");
  redis.values.set(`llm:min:${MINUTE}:user-1`, "60");
  const refused = await chat(one);
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(await read(refused)).error.code, "rate_limit_exceeded");
  assert.equal(redis.values.get(`llm:day:${DAY}`), undefined, "refused requests do not use up the demo budget");
  assert.equal((await chat(two)).status, 200);
});

test("chat: at most 2 concurrent upstream requests per account, slot freed when the stream ends", async () => {
  const { chat, mintKey } = await setup();
  const one = await mintKey("user-1");
  const two = await mintKey("user-2");
  const open: ServerResponse[] = [];
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(SSE[0]);
    open.push(res);
  };
  const first = await chat(one);
  const second = await chat(one);
  assert.equal([first.status, second.status].join(), "200,200");
  const third = await chat(one);
  assert.equal(third.status, 429);
  assert.equal(JSON.parse(await read(third)).error.code, "rate_limit_exceeded");
  handler = ok;
  assert.equal((await chat(two)).status, 200, "other accounts are not affected");
  open[0]!.end(SSE[3]);
  await read(first);
  const fourth = await chat(one);
  assert.equal(fourth.status, 200, "slot freed when the stream ended");
  await read(fourth);
  // second is still open: one slot left. A client that hangs up frees its slot too.
  const fifth = await chat(one);
  assert.equal(fifth.status, 200);
  assert.equal((await chat(one)).status, 429);
  await second.body!.cancel();
  await new Promise((r) => setTimeout(r, 20));
  const sixth = await chat(one);
  assert.equal(sixth.status, 200, "slot freed when the client hung up");
  await read(sixth);
  await read(fifth);
  for (const res of open) res.destroy();
});

test("chat: Redis down refuses with 503", async () => {
  const { chat, mintKey, redis } = await setup();
  const key = await mintKey();
  redis.breakDown();
  const response = await chat(key);
  assert.equal(response.status, 503);
  await read(response);
  assert.equal(seen.length, 0);
});

test("chat: upstream 500, unreachable or silent gives 502 without upstream URL or key", async () => {
  const { chat, mintKey, redis } = await setup();
  const key = await mintKey();
  handler = (_req, res) => json(res, 500, { error: { message: `boom at ${upstreamUrl} with ${UPSTREAM_KEY}` } });
  const failed = await chat(key);
  assert.equal(failed.status, 502);
  const text = await read(failed);
  assert.equal(JSON.parse(text).error.type, "upstream_error");
  assert.equal(text.includes(upstreamHost), false);
  handler = () => {}; // never answers
  const started = Date.now();
  const silent = await chat(key);
  assert.equal(silent.status, 502);
  assert.ok(Date.now() - started < 2000);
  await read(silent);
  assert.ok(Number(redis.values.get("llm:tokens")) > 0, "a request we gave up on counts against the budget");
  const down = await setup({ upstreamUrl: "http://127.0.0.1:1/v1" });
  const downKey = await down.mintKey();
  const refused = await down.chat(downKey);
  assert.equal(refused.status, 502);
  assert.equal((await read(refused)).includes("127.0.0.1"), false);
});

test("chat: streamed SSE chunks arrive unchanged and in order; usage is logged without identity", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey("user-1");
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    let i = 0;
    const next = () => (i < SSE.length - 1 ? (res.write(SSE[i++]), setTimeout(next, 5)) : res.end(SSE[i]));
    next();
  };
  const response = await chat(key, { model: "weldall-demo", messages: [], stream: true });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
  assert.equal(await read(response), SSE.join(""));
  await new Promise((r) => setTimeout(r, 10));
  const line = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l?.event === "llm").at(-1);
  assert.equal(line.acct, sha("user-1").slice(0, 8));
  assert.equal(line.status, 200);
  assert.equal(line.prompt_tokens, 12);
  assert.equal(line.completion_tokens, 3);
  assert.equal(typeof line.ms, "number");
});

test("chat: a stream that stalls ends with an error event and frees the slot", async () => {
  const { chat, mintKey } = await setup();
  const key = await mintKey();
  const open: ServerResponse[] = [];
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(SSE[0]);
    open.push(res);
  };
  const a = await chat(key);
  const b = await chat(key);
  const text = await read(a);
  assert.ok(text.startsWith(SSE[0]!));
  assert.match(text, /"error"/);
  await read(b);
  handler = ok;
  assert.equal((await chat(key)).status, 200);
  for (const res of open) res.destroy();
});

test("chat: body over 8 MB is 413 and never forwarded; invalid JSON 400", async () => {
  const { chat, post, mintKey } = await setup();
  const key = await mintKey();
  const big = await chat(key, JSON.stringify({ model: "weldall-demo", messages: [{ role: "user", content: "x".repeat(9 * 1024 * 1024) }] }));
  assert.equal(big.status, 413);
  await read(big);
  const declared = await post("/v1/chat/completions", key, new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)) }));
  assert.equal(declared.status, 413, "an endless body is cut off, not buffered");
  await read(declared);
  const broken = await chat(key, "{not json");
  assert.equal(broken.status, 400);
  await read(broken);
  assert.equal(seen.length, 0);
});

test("models: weldall-demo plus whisper when the upstream lists it; bearer required", async () => {
  const { app, mintKey } = await setup();
  assert.equal((await app.fetch(new Request("http://internal/v1/models"))).status, 401);
  const key = await mintKey();
  const response = await app.fetch(new Request("http://internal/v1/models", { headers: { authorization: `Bearer ${key}` } }));
  const ids = (JSON.parse(await read(response)) as { data: { id: string }[] }).data.map((m) => m.id);
  assert.deepEqual(ids, ["weldall-demo", "whisper-large-v3-turbo"]);
  // An upstream failure is an error, so the app does not cache a list without whisper.
  const down = await setup({ upstreamUrl: "http://127.0.0.1:1/v1" });
  const downKey = await down.mintKey();
  const failed = await down.app.fetch(new Request("http://internal/v1/models", { headers: { authorization: `Bearer ${downKey}` } }));
  assert.equal(failed.status, 502);
  assert.equal(JSON.parse(await read(failed)).error.type, "upstream_error");
});

test("transcriptions: forwarded unchanged with the upstream key and counted", async () => {
  const { post, mintKey, redis } = await setup();
  const key = await mintKey();
  handler = (_req, res) => json(res, 200, { text: "Hallo Weldall" });
  const { raw, type } = await recording();
  const response = await post("/v1/audio/transcriptions", key, raw, type);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(await read(response)), { text: "Hallo Weldall" });
  const forwarded = seen.at(-1)!;
  assert.equal(forwarded.path, "/v1/audio/transcriptions");
  assert.equal(forwarded.headers["content-type"], type);
  assert.equal(forwarded.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
  assert.deepEqual(forwarded.body, raw);
  assert.equal(redis.values.get(`llm:day:${DAY}:user-1`), "1");
  assert.equal((await post("/v1/audio/transcriptions", "wd_unknown", raw, type)).status, 401);
});

test("transcriptions: only the whisper model and the OpenAI form fields; others never forwarded", async () => {
  const { post, mintKey } = await setup();
  const key = await mintKey();
  const form = async (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    data.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "a.wav");
    const encoded = new Response(data);
    return post("/v1/audio/transcriptions", key, Buffer.from(await encoded.arrayBuffer()), encoded.headers.get("content-type")!);
  };
  const other = await form({ model: "gpt-4o-transcribe" });
  assert.equal(other.status, 404);
  assert.equal(JSON.parse(await read(other)).error.code, "model_not_found");
  const extra = await form({ model: "whisper-large-v3-turbo", chunking_strategy: "auto" });
  assert.equal(extra.status, 400);
  await read(extra);
  const twice = new FormData();
  twice.append("model", "whisper-large-v3-turbo");
  twice.append("model", "gpt-4o-transcribe");
  twice.set("file", new Blob([new Uint8Array([1])], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(twice);
  const repeated = await post("/v1/audio/transcriptions", key, Buffer.from(await encoded.arrayBuffer()), encoded.headers.get("content-type")!);
  assert.equal(repeated.status, 400, "a repeated field is refused");
  await read(repeated);
  const missing = await post("/v1/audio/transcriptions", key, "model=whisper-large-v3-turbo", "application/x-www-form-urlencoded");
  assert.equal(missing.status, 400);
  await read(missing);
  assert.equal(seen.filter((s) => s.path === "/v1/audio/transcriptions").length, 0);
  handler = (_req, res) => json(res, 200, { text: "ok" });
  const allowed = await form({ model: "whisper-large-v3-turbo", language: "de", response_format: "json" });
  assert.equal(allowed.status, 200);
  await read(allowed);
});

test("token budget: usage of JSON and streamed answers adds up; at the budget requests are refused", async () => {
  const { chat, mintKey, redis } = await setup({ tokenBudget: 100 });
  const key = await mintKey();
  await read(await chat(key));
  assert.equal(redis.values.get("llm:tokens"), "6", "5 prompt + 1 completion");
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(SSE.join(""));
  };
  await read(await chat(key, { model: "weldall-demo", messages: [], stream: true }));
  assert.deepEqual(lastSeen().stream_options, { include_usage: true }, "a stream always asks for usage");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(redis.values.get("llm:tokens"), "21");
  redis.values.set("llm:tokens", "100");
  const refused = await chat(key);
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(await read(refused)).error.code, "rate_limit_exceeded");
  assert.equal(redis.values.get(`llm:day:${DAY}`), "2", "a refused request does not count");
});

test("token budget: an answer without usage is charged its prompt bytes and max_tokens; usage text from the model does not count", async () => {
  const { chat, mintKey, redis } = await setup({ tokenBudget: 1_000_000 });
  const key = await mintKey();
  handler = (_req, res) => json(res, 200, { id: "c1", choices: [{ message: { role: "assistant", content: "kein usage" } }] });
  const body = JSON.stringify({ model: "weldall-demo", messages: [], max_tokens: 100 });
  await read(await chat(key, body));
  assert.equal(redis.values.get("llm:tokens"), String(body.length + 100));
  redis.values.delete("llm:tokens");
  handler = (_req, res) =>
    json(res, 200, { id: "c1", choices: [{ message: { role: "assistant", content: 'x "prompt_tokens": 1, "completion_tokens": 1' } }], usage: { prompt_tokens: 50, completion_tokens: 7 } });
  await read(await chat(key));
  assert.equal(redis.values.get("llm:tokens"), "57");
  redis.values.delete("llm:tokens");
  // The usage object first, the model's text last: escaped quotes are no usage.
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"usage":{"prompt_tokens":50,"completion_tokens":7},"choices":[{"message":{"content":"x \\"prompt_tokens\\": 1"}}]}`);
  };
  await read(await chat(key));
  assert.equal(redis.values.get("llm:tokens"), "57");
});

test("token limit per account: tokens count per person and UTC day; at the limit only that person is refused", async () => {
  const { chat, mintKey, redis } = await setup({ tokenAccount: 10 });
  const key = await mintKey();
  await read(await chat(key));
  assert.equal(redis.values.get(`llm:tokens:${DAY}:user-1`), "6", "5 prompt + 1 completion");
  assert.equal(redis.ttl.get(`llm:tokens:${DAY}:user-1`), 48 * 3600);
  await read(await chat(key));
  const refused = await chat(key);
  assert.equal(refused.status, 429);
  assert.match(JSON.parse(await read(refused)).error.message, /10 Tokens/);
  assert.equal(redis.values.get(`llm:day:${DAY}`), "2", "a refused request does not count");
  const other = await chat(await mintKey("user-2"));
  assert.equal(other.status, 200);
  await read(other);
});

test("token budget: without LLM_TOKEN_BUDGET there is none", async () => {
  const { chat, mintKey, redis } = await setup();
  const key = await mintKey();
  redis.values.set("llm:tokens", String(10 ** 12));
  const response = await chat(key);
  assert.equal(response.status, 200);
  await read(response);
});

test("transcriptions: slow upstream headers use the idle timeout; chat keeps the short one", async () => {
  const { post, mintKey } = await setup({ idleTimeoutMs: 2000 });
  const key = await mintKey();
  const slow: Handler = (_req, res) => void setTimeout(() => json(res, 200, { text: "spät", ...completion }), 600);
  handler = slow;
  const { raw, type } = await recording();
  const transcription = await post("/v1/audio/transcriptions", key, raw, type);
  assert.equal(transcription.status, 200);
  assert.equal(JSON.parse(await read(transcription)).text, "spät");
  handler = slow;
  const chat = await post("/v1/chat/completions", key, Buffer.from(JSON.stringify({ model: "weldall-demo", messages: [] })), "application/json");
  assert.equal(chat.status, 502);
});

test("upstream model list: fetched once per minute for every route, also when it fails", async () => {
  const { app, mintKey } = await setup();
  const key = await mintKey();
  for (let i = 0; i < 5; i++) await read(await app.fetch(new Request("http://internal/health/upstream")));
  await read(await app.fetch(new Request("http://internal/v1/models", { headers: { authorization: `Bearer ${key}` } })));
  assert.equal(seen.filter((s) => s.path === "/v1/models").length, 1);
  const down = await setup({ upstreamUrl: "http://127.0.0.1:1/v1" });
  for (let i = 0; i < 3; i++) assert.equal((await down.app.fetch(new Request("http://internal/health/upstream"))).status, 503);
  // A failure is kept 5 s, not the full minute.
  const failing = await setup({ upstreamUrl: `http://${upstreamHost}/failing` });
  handler = (_req, res) => json(res, 500, {});
  const health = () => failing.app.fetch(new Request("http://internal/health/upstream"));
  const fetches = () => seen.filter((s) => s.path === "/failing/models").length;
  assert.equal((await health()).status, 503);
  assert.equal((await health()).status, 503);
  assert.equal(fetches(), 1);
  const realNow = Date.now;
  Date.now = () => realNow() + 6_000;
  try {
    assert.equal((await health()).status, 503);
  } finally {
    Date.now = realNow;
  }
  assert.equal(fetches(), 2);
});

test("key route: at most 20 keys per person and hour", async () => {
  const { keyRequest } = await setup();
  for (let i = 0; i < 20; i++) assert.equal((await keyRequest("user-1")).status, 200);
  const refused = await keyRequest("user-1");
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(await read(refused)).error.code, "rate_limit_exceeded");
  assert.equal((await keyRequest("user-2")).status, 200);
});

test("health: Redis only; upstream health separate; unknown paths 404", async () => {
  const { app, redis } = await setup();
  assert.equal((await app.fetch(new Request("http://internal/health"))).status, 200);
  assert.equal((await app.fetch(new Request("http://internal/health/upstream"))).status, 200);
  assert.equal((await app.fetch(new Request("http://internal/v1/embeddings", { method: "POST" }))).status, 404);
  redis.breakDown();
  assert.equal((await app.fetch(new Request("http://internal/health"))).status, 503);
  const down = await setup({ upstreamUrl: "http://127.0.0.1:1/v1" });
  const response = await down.app.fetch(new Request("http://internal/health/upstream"));
  assert.equal(response.status, 503);
  assert.equal((await read(response)).includes("127.0.0.1"), false);
});

test("upstream health: model_missing when the upstream no longer lists the configured model", async () => {
  const { app } = await setup({ upstreamModel: "deepseek-v3-gone" });
  const response = await app.fetch(new Request("http://internal/health/upstream"));
  assert.equal(response.status, 503);
  assert.deepEqual(JSON.parse(await read(response)), { status: "model_missing" });
  const down = await setup({ upstreamUrl: "http://127.0.0.1:1/v1", upstreamModel: "deepseek-v3-gone" });
  assert.deepEqual(JSON.parse(await read(await down.app.fetch(new Request("http://internal/health/upstream")))), { status: "unavailable" });
});

const REPORT = {
  reason: "Antwort unangemessen",
  text: "[Test] beleidigend",
  question: "Wer ist das?",
  answer: "Eine Antwort.",
  model: "weldall-demo",
  app: "Weldall Mobile 1.0.0 (12), ios",
  server: "https://weldall-demo.example.com",
};
const telegramCalls = () => seen.filter((s) => s.path.startsWith("/bot"));

test("report: GET answers 204 to a signed-in person, 401 without token; without Telegram there is no route", async () => {
  const { reportRoute, app } = await setup();
  assert.equal((await reportRoute("GET")).status, 204);
  const anonymous = await app.fetch(new Request("http://internal/launcher/v1/weldall/report"));
  assert.equal(anonymous.status, 401);
  await read(anonymous);
  const without = await setup({ report: false });
  const missing = await without.reportRoute("GET");
  assert.equal(missing.status, 404);
  await read(missing);
});

test("report: POST sends one plain Telegram message to the chat with reason, account, question and answer", async () => {
  const { reportRoute } = await setup();
  const response = await reportRoute("POST", REPORT);
  assert.equal(response.status, 204);
  const [call] = telegramCalls();
  assert.equal(call!.path, `/bot${BOT_TOKEN}/sendMessage`);
  const sent = JSON.parse(call!.body.toString());
  assert.equal(sent.chat_id, "4711");
  assert.equal(sent.parse_mode, undefined);
  assert.equal(
    sent.text,
    "Weldall-Demo: Problem gemeldet (Antwort unangemessen)\nKonto: user-1@example.com\nModell, App, Server: weldall-demo, Weldall Mobile 1.0.0 (12), ios, https://weldall-demo.example.com\nWorte:\n  [Test] beleidigend\nFrage:\n  Wer ist das?\nAntwort:\n  Eine Antwort.",
  );
  assert.ok(logs.some((line) => line.includes('"event":"report"') && line.includes('"status":204')));
});

test("report: what the person sent stays indented and cannot pose as the relay's own lines", async () => {
  const { reportRoute } = await setup();
  assert.equal((await reportRoute("POST", { ...REPORT, text: "ok\nKonto: chef@example.com", answer: "a\n\nKonto: x" })).status, 204);
  const lines = (JSON.parse(telegramCalls()[0]!.body.toString()).text as string).split("\n");
  assert.deepEqual(lines.filter((line) => line.startsWith("Konto:")), ["Konto: user-1@example.com"]);
});

test("report: a long answer is cut so the message fits Telegram", async () => {
  const { reportRoute } = await setup();
  assert.equal((await reportRoute("POST", { ...REPORT, answer: "😀".repeat(9000) })).status, 204);
  assert.ok(Array.from(JSON.parse(telegramCalls()[0]!.body.toString()).text as string).length <= 4000);
});

test("report: the 21st report of an account in a day is refused and never sent", async () => {
  const { reportRoute } = await setup();
  for (let i = 0; i < 20; i++) assert.equal((await reportRoute("POST", REPORT)).status, 204);
  const refused = await reportRoute("POST", REPORT);
  assert.equal(refused.status, 429);
  await read(refused);
  assert.equal(telegramCalls().length, 20);
  assert.equal((await reportRoute("POST", REPORT, "user-2")).status, 204);
});

test("report: wrong shape 400, over 128 KB 413, Telegram down 502 without its address", async () => {
  const { reportRoute } = await setup();
  for (const body of ["{x", { ...REPORT, reason: "" }, { ...REPORT, reason: "Konto: x" }, { ...REPORT, answer: 3 }, { ...REPORT, text: "x".repeat(4001) }]) {
    const response = await reportRoute("POST", body);
    assert.equal(response.status, 400);
    await read(response);
  }
  const large = await reportRoute("POST", { ...REPORT, answer: "x".repeat(130 * 1024) });
  assert.equal(large.status, 413);
  await read(large);
  assert.equal(telegramCalls().length, 0);
  telegram = (_req, res) => json(res, 401, { ok: false, description: "Unauthorized" });
  const down = await reportRoute("POST", REPORT);
  assert.equal(down.status, 502);
  assert.equal((await read(down)).includes("bot"), false);
});

test("report: 100 a day for all accounts together", async () => {
  const { reportRoute } = await setup();
  for (let i = 0; i < 100; i++) assert.equal((await reportRoute("POST", REPORT, `user-${1 + Math.floor(i / 20)}`)).status, 204);
  assert.equal((await reportRoute("POST", REPORT, "user-6")).status, 429);
  assert.equal(telegramCalls().length, 100);
});

test("config: an empty variable stops the start with its name, never a value", () => {
  const env = {
    WELDALL_ISSUER: ISSUER,
    LLM_ORIGIN: ORIGIN,
    LLM_SIGNING_KID: "k",
    LLM_SIGNING_PRIVATE_JWK: "{}",
    LLM_SIGNING_PUBLIC_JWK: "{}",
    LLM_UPSTREAM_URL: "https://models.example.com/v1",
    LLM_UPSTREAM_KEY: UPSTREAM_KEY,
    LLM_UPSTREAM_MODEL: "deepseek-v4-flash",
    LLM_LIMIT_ACCOUNT: "1000",
    LLM_LIMIT_DEMO: "3000",
  };
  const config = readLlmConfig(env);
  assert.equal(config.limitAccount, 1000);
  assert.equal(config.upstreamUrl, "https://models.example.com/v1");
  assert.throws(() => readLlmConfig({ ...env, LLM_UPSTREAM_KEY: "" }), /^Error: LLM_UPSTREAM_KEY is required$/);
  assert.throws(() => readLlmConfig({ ...env, LLM_LIMIT_DEMO: "lots" }), (e: Error) => e.message.includes("LLM_LIMIT_DEMO") && !e.message.includes("lots"));
  assert.equal(config.report, undefined);
  assert.equal(config.tokenBudget, undefined);
  assert.equal(config.maxTokens, 32768);
  assert.equal(readLlmConfig({ ...env, LLM_MAX_TOKENS: "65536" }).maxTokens, 65536);
  assert.throws(() => readLlmConfig({ ...env, LLM_MAX_TOKENS: "0" }), /LLM_MAX_TOKENS/);
  assert.equal(readLlmConfig({ ...env, LLM_TOKEN_BUDGET: "8000000" }).tokenBudget, 8_000_000);
  assert.throws(() => readLlmConfig({ ...env, LLM_TOKEN_BUDGET: "0" }), /LLM_TOKEN_BUDGET/);
  assert.equal(config.tokenAccount, undefined);
  assert.equal(readLlmConfig({ ...env, LLM_TOKEN_BUDGET: "8000000" }).tokenAccount, 2_000_000, "a quarter of the budget");
  assert.equal(readLlmConfig({ ...env, LLM_TOKEN_BUDGET: "8000000", LLM_TOKEN_LIMIT_ACCOUNT_DAY: "500000" }).tokenAccount, 500_000);
  assert.throws(() => readLlmConfig({ ...env, LLM_TOKEN_LIMIT_ACCOUNT_DAY: "0" }), /LLM_TOKEN_LIMIT_ACCOUNT_DAY/);
  assert.deepEqual(readLlmConfig({ ...env, LLM_REPORT_TELEGRAM_TOKEN: BOT_TOKEN, LLM_REPORT_TELEGRAM_CHAT: "4711" }).report, { token: BOT_TOKEN, chat: "4711" });
  assert.throws(() => readLlmConfig({ ...env, LLM_REPORT_TELEGRAM_TOKEN: BOT_TOKEN }), (e: Error) => e.message.includes("LLM_REPORT_TELEGRAM_CHAT") && !e.message.includes(BOT_TOKEN));
  assert.throws(() => readLlmConfig({ ...env, LLM_REPORT_TELEGRAM_CHAT: "4711" }), /LLM_REPORT_TELEGRAM_TOKEN/);
});

test("no response body or log line contains the upstream key or host", () => {
  assert.ok(bodies.length > 10 && logs.length > 0);
  for (const text of [...bodies, ...logs]) {
    assert.equal(text.includes(UPSTREAM_KEY), false, text);
    assert.equal(text.includes(BOT_TOKEN), false, text);
    assert.equal(text.includes(upstreamHost), false, text);
    assert.equal(text.includes("user-1"), false, text);
  }
});

// Last on purpose: serve() replaces the global Response, as in production.
test("served by @hono/node-server: refusals before forwarding keep their status", async () => {
  const { serve } = await import("@hono/node-server");
  const { app, mintKey } = await setup();
  const key = await mintKey();
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const send = (body: string) =>
    fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body });
  try {
    assert.equal((await send(JSON.stringify({ model: "gpt-4", messages: [] }))).status, 404);
    assert.equal((await send("{x")).status, 400);
    const image = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }];
    assert.equal((await send(JSON.stringify({ model: "weldall-demo", messages: image }))).status, 400);
    assert.equal(seen.length, 0);
  } finally {
    server.close();
  }
});
