import { createHash, randomBytes } from "node:crypto";
import type { ReplayStore } from "@weldall/sdk";
import { initWeldall } from "@weldall/sdk/hono";
import { Hono } from "hono";
import { readConfig, required } from "../shared/config.js";
import { canonicalFetch, type Env } from "../shared/service.js";
import { concurrency, countRequest, type Limit, type RedisLike } from "./limits.js";

export const MODEL = "weldall-demo";
const WHISPER = "whisper-large-v3-turbo";
const SCOPE = "llm-proxy:key";
const MAX_BODY = 12 * 1024 * 1024;
const KEY_TTL = 24 * 3600;
/** The OpenAI chat fields an AI SDK openai-compatible client sends; everything else is dropped. */
const CHAT_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options", "temperature",
  "top_p", "stop", "response_format", "presence_penalty", "frequency_penalty", "seed", "user",
] as const;

export type LlmConfig = ReturnType<typeof readConfig> & {
  upstreamUrl: string;
  upstreamKey: string;
  upstreamModel: string;
  limitAccount: number;
  limitDemo: number;
  limitPerMinute: number;
  limitConcurrent: number;
  maxTokens: number;
};

/** Errors name the variable, never its value, so the start log stays clean. */
export function readLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  // Unset or empty takes the fallback; anything else must be a positive integer.
  const positive = (name: string, fallback?: number) => {
    if (fallback !== undefined && !env[name]?.trim()) return fallback;
    const value = Number(required(env, name));
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  const upstreamUrl = required(env, "LLM_UPSTREAM_URL").replace(/\/+$/, "");
  if (!URL.canParse(upstreamUrl)) throw new Error("LLM_UPSTREAM_URL must be a URL");
  return {
    ...readConfig("LLM", env),
    upstreamUrl,
    upstreamKey: required(env, "LLM_UPSTREAM_KEY"),
    upstreamModel: required(env, "LLM_UPSTREAM_MODEL"),
    limitAccount: positive("LLM_LIMIT_ACCOUNT"),
    limitDemo: positive("LLM_LIMIT_DEMO"),
    limitPerMinute: positive("LLM_LIMIT_PER_MINUTE", 60),
    limitConcurrent: positive("LLM_LIMIT_CONCURRENT", 2),
    maxTokens: positive("LLM_MAX_TOKENS", 8192),
  };
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

/** OpenAI-style error body. */
const failure = (message: string, type: string, code: string | null) => ({ error: { message, type, code } });
const refuse = (status: number, message: string, type: string, code: string | null) =>
  Response.json(failure(message, type, code), { status, headers: { "cache-control": "no-store" } });
const invalidKey = () => refuse(401, "Der Schlüssel ist unbekannt oder abgelaufen.", "invalid_request_error", "invalid_api_key");
const unavailable = () => refuse(503, "Der Dienst ist gerade nicht verfügbar.", "service_unavailable", null);
const upstreamDown = () => refuse(502, "Das Modell ist gerade nicht erreichbar.", "upstream_error", null);
const badRequest = (message: string) => refuse(400, message, "invalid_request_error", null);
const remoteMedia = () => refuse(400, "Bilder und andere Medien nur als data:-URI, nie als Adresse.", "invalid_request_error", "invalid_image_url");
const modelNotFound = () => refuse(404, `Hier gibt es nur das Modell "${MODEL}".`, "invalid_request_error", "model_not_found");

function limited(limit: Limit, config: LlmConfig) {
  const message = {
    minute: `Höchstens ${config.limitPerMinute} Anfragen pro Minute. Bitte kurz warten.`,
    concurrent: `Höchstens ${config.limitConcurrent} Anfragen gleichzeitig. Bitte warten, bis eine Antwort fertig ist.`,
    account: `Das Tageslimit von ${config.limitAccount} Anfragen für dieses Konto ist erreicht. Ab 0 Uhr UTC geht es weiter.`,
    demo: "Das Tageslimit der Demo ist erreicht. Ab 0 Uhr UTC geht es weiter.",
  }[limit];
  return refuse(429, message, "rate_limit_error", "rate_limit_exceeded");
}

/** The body up to MAX_BODY bytes; null when it is larger, without reading the rest. */
async function readLimited(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/** Token counts from the last usage object in the tail of an answer, if any. */
function usage(text: string) {
  const last = (name: string) => [...text.matchAll(new RegExp(`"${name}":\\s*(\\d+)`, "g"))].at(-1)?.[1];
  const prompt = last("prompt_tokens");
  const completion = last("completion_tokens");
  return prompt === undefined ? {} : { prompt_tokens: Number(prompt), completion_tokens: completion === undefined ? undefined : Number(completion) };
}

/**
 * True when every content is a string, null or a list of parts, and every media part
 * (image_url, video_url, audio_url, any *_url) carries a data: URI.
 * The upstream would fetch any other URL itself, from inside our network.
 */
function inlineMediaOnly(messages: unknown) {
  if (!Array.isArray(messages)) return true;
  return messages.every((message) => {
    const content = (message as { content?: unknown } | null)?.content;
    if (content === undefined || content === null || typeof content === "string") return true;
    if (!Array.isArray(content)) return false;
    return content.every((part) =>
      Object.entries((part ?? {}) as Record<string, unknown>).every(([field, value]) => {
        if (!field.endsWith("_url")) return true;
        const url = typeof value === "string" ? value : (value as { url?: unknown } | null)?.url;
        return typeof url === "string" && url.startsWith("data:");
      }),
    );
  });
}

type Prepared = { body: Uint8Array<ArrayBuffer>; type: string };

export function createApp(
  config: LlmConfig,
  replay: ReplayStore,
  redis: RedisLike,
  options: { now?: () => Date; connectTimeoutMs?: number; idleTimeoutMs?: number } = {},
) {
  const now = options.now ?? (() => new Date());
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const upstreamAuth = { authorization: `Bearer ${config.upstreamKey}` };
  const slots = concurrency(config.limitConcurrent);
  const weldall = initWeldall(config.issuer, {
    resource: `${config.origin}/launcher/v1/weldall`,
    publicOrigin: config.origin,
    clientId: "weldall-cli-at-llm",
    supportedScopes: [SCOPE],
    signingKey: config.signingKey,
    replayStore: replay,
  });
  const app = new Hono<Env>();
  weldall.registerRoutes(app);

  /** The subject a relay key belongs to; null when unknown or expired. Throws when Redis fails. */
  const subjectOf = async (request: Request) => {
    const match = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "");
    return match ? redis.get(`llm:key:${sha256(match[1]!)}`) : null;
  };

  const upstreamModels = async () => {
    const response = await fetch(`${config.upstreamUrl}/models`, { headers: upstreamAuth, signal: AbortSignal.timeout(connectTimeoutMs) });
    if (!response.ok) throw new Error("upstream models unavailable");
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).map((model) => model.id);
  };

  /** Sends one counted request upstream and streams the answer back unchanged. */
  async function forward(path: string, prepared: Prepared, acct: string, release: () => void, started: number, headerTimeoutMs: number) {
    const abort = new AbortController();
    let timer = setTimeout(() => abort.abort(), headerTimeoutMs);
    let finished = false;
    const finish = (status: number, extra: Record<string, unknown> = {}) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      release();
      log({ event: "llm", acct, status, ms: Date.now() - started, ...extra });
    };
    let upstream: Response;
    try {
      upstream = await fetch(`${config.upstreamUrl}${path}`, {
        method: "POST",
        headers: { ...upstreamAuth, "content-type": prepared.type },
        body: prepared.body,
        signal: abort.signal,
      });
    } catch {
      finish(502);
      return upstreamDown();
    }
    clearTimeout(timer);
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel().catch(() => {});
      // The upstream error text is not passed on: it may name the upstream host or model.
      if ([400, 413, 422].includes(upstream.status)) {
        finish(400);
        return badRequest("Das Modell hat die Anfrage abgelehnt.");
      }
      finish(502);
      return upstreamDown();
    }
    const type = upstream.headers.get("content-type") ?? "application/json";
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        timer = setTimeout(() => abort.abort(), idleTimeoutMs);
        try {
          const chunk = await reader.read();
          clearTimeout(timer);
          if (chunk.done) {
            finish(upstream.status, usage(tail));
            controller.close();
            return;
          }
          tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-4096);
          controller.enqueue(chunk.value);
        } catch {
          finish(502, { broken: true });
          if (!type.startsWith("text/event-stream")) return controller.error(new Error("upstream stream failed"));
          const event = failure("Das Modell hat die Antwort abgebrochen.", "upstream_error", null);
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          controller.close();
        }
      },
      async cancel() {
        finish(upstream.status, { cancelled: true });
        abort.abort();
        await reader.cancel().catch(() => {});
      },
    });
    return new Response(body, { status: upstream.status, headers: { "content-type": type, "cache-control": "no-store" } });
  }

  /** Key, size, request and limit checks shared by chat and transcription. */
  async function relay(request: Request, path: string, headerTimeoutMs: number, prepare: (body: Uint8Array<ArrayBuffer>, type: string) => Promise<Prepared | Response>) {
    const started = Date.now();
    let acct: string | undefined;
    const done = (response: Response) => {
      log({ event: "llm", ...(acct ? { acct } : {}), status: response.status, ms: Date.now() - started });
      return response;
    };
    let subject: string | null;
    try {
      subject = await subjectOf(request);
    } catch {
      return done(unavailable());
    }
    if (!subject) return done(invalidKey());
    acct = sha256(subject).slice(0, 8);
    const body = await readLimited(request);
    if (!body) return done(refuse(413, "Die Anfrage ist größer als 12 MB.", "invalid_request_error", "request_too_large"));
    const prepared = await prepare(body, request.headers.get("content-type") ?? "");
    // Not instanceof: @hono/node-server replaces the global Response, so a refusal built here is no instance of it.
    if ("status" in prepared) return done(prepared);
    const release = slots.acquire(subject);
    let exceeded: Limit | null = release ? null : "concurrent";
    if (release) {
      try {
        exceeded = await countRequest(redis, subject, now(), { minute: config.limitPerMinute, account: config.limitAccount, demo: config.limitDemo });
      } catch {
        release();
        return done(unavailable());
      }
    }
    if (exceeded) {
      release?.();
      log({ event: "limit", acct, limit: exceeded });
      return done(limited(exceeded, config));
    }
    return forward(path, prepared, acct, release!, started, headerTimeoutMs);
  }

  app.post("/launcher/v1/weldall/key", weldall.protect({ scopes: [SCOPE] }), async (c) => {
    const auth = c.get("weldallAuth");
    // A model key belongs to a person; machine clients never get one.
    if (auth.identityType !== "user") return refuse(403, "Nur angemeldete Personen bekommen einen Modellschlüssel.", "invalid_request_error", "user_required");
    const key = `wd_${randomBytes(32).toString("base64url")}`;
    try {
      await redis.set(`llm:key:${sha256(key)}`, auth.subject, { EX: KEY_TTL });
    } catch {
      return unavailable();
    }
    c.header("cache-control", "no-store");
    return c.json({ api_key: key });
  });

  app.get("/v1/models", async (c) => {
    try {
      if (!(await subjectOf(c.req.raw))) return invalidKey();
    } catch {
      return unavailable();
    }
    // A failure is an error, not a list without whisper: the app caches a successful answer.
    let upstream: unknown[];
    try {
      upstream = await upstreamModels();
    } catch {
      return upstreamDown();
    }
    const ids = upstream.includes(WHISPER) ? [MODEL, WHISPER] : [MODEL];
    return c.json({ object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: "weldall-demo" })) });
  });

  app.post("/v1/chat/completions", (c) =>
    relay(c.req.raw, "/chat/completions", connectTimeoutMs, async (raw) => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return badRequest("Die Anfrage ist kein gültiges JSON.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("Die Anfrage muss ein JSON-Objekt sein.");
      if (body.model !== MODEL) return modelNotFound();
      if (!inlineMediaOnly(body.messages)) return remoteMedia();
      const given = body.max_completion_tokens ?? body.max_tokens;
      // Allowlist: n, best_of, min_tokens, ignore_eos and other extensions would bypass the token cap.
      const forwarded: Record<string, unknown> = {};
      for (const field of CHAT_FIELDS) if (field in body) forwarded[field] = body[field];
      forwarded.model = config.upstreamModel;
      forwarded.max_tokens = typeof given === "number" && given > 0 ? Math.min(given, config.maxTokens) : config.maxTokens;
      return { body: new TextEncoder().encode(JSON.stringify(forwarded)), type: "application/json" };
    }),
  );

  // The upstream sends headers only after the whole transcription, so the idle timeout also bounds processing.
  app.post("/v1/audio/transcriptions", (c) =>
    relay(c.req.raw, "/audio/transcriptions", idleTimeoutMs, async (body, type) => {
      try {
        if (!(await upstreamModels()).includes(WHISPER)) return refuse(404, "Diktat ist gerade nicht verfügbar.", "invalid_request_error", "model_not_found");
      } catch {
        return upstreamDown();
      }
      return { body, type };
    }),
  );

  // Redis only: an upstream outage must not restart the container.
  app.get("/health", async (c) => {
    try {
      await redis.ping();
      return c.json({ status: "ok" });
    } catch {
      return c.json({ status: "unavailable" }, 503);
    }
  });
  app.get("/health/upstream", async (c) => {
    try {
      await upstreamModels();
      return c.json({ status: "ok" });
    } catch {
      return c.json({ status: "unavailable" }, 503);
    }
  });

  app.notFound(() => refuse(404, "Nicht gefunden.", "invalid_request_error", "not_found"));
  // No error details: they could carry the upstream address.
  app.onError((error) => {
    log({ event: "error", name: error.name });
    return refuse(500, "Interner Fehler.", "server_error", null);
  });

  return { app, fetch: canonicalFetch(config.origin, app) };
}
