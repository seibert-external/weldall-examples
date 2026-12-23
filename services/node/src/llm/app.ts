import { createHash, randomBytes } from "node:crypto";
import type { ReplayStore } from "@weldall/sdk";
import { initWeldall } from "@weldall/sdk/hono";
import { Hono } from "hono";
import { z } from "zod";
import { readConfig, required } from "../shared/config.js";
import { canonicalFetch, type Env } from "../shared/service.js";
import { type Directory, readDirectory, registerDirectory } from "./directory.js";
import { CONCURRENT, chargeTokens, concurrency, countKey, countReport, countRequest, KEYS_PER_HOUR, type Limit, PER_MINUTE, type RedisLike } from "./limits.js";

export const MODEL = "weldall-demo";
const WHISPER = "whisper-large-v3-turbo";
const SCOPE = "llm-proxy:key";
/** Room for inline screenshots and a few minutes of dictation; bounds the relay's memory per request. */
const MAX_BODY = 8 * 1024 * 1024;
/** Room for long reasoning before the answer; the upstream allows far more. LLM_MAX_TOKENS overrides it. */
const MAX_TOKENS = 32768;
/** A prompt cannot be longer than the model's context; bounds the charge for an answer without usage. */
const MAX_PROMPT_TOKENS = 128_000;
/** The upstream model list is fetched at most this often, so open routes cannot flood the upstream. */
const MODELS_TTL = 60_000;
const MODELS_FAILURE_TTL = 5_000;
const KEY_TTL = 24 * 3600;
const MAX_REPORT = 128 * 1024;
/** Telegram takes at most 4096 characters per message. */
const MESSAGE_LENGTH = 4000;
/** The OpenAI chat fields an AI SDK openai-compatible client sends; everything else is dropped. */
const CHAT_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options", "temperature",
  "top_p", "stop", "response_format", "presence_penalty", "frequency_penalty", "seed", "user",
] as const;
/** The OpenAI transcription form fields; a form with any other field is refused. */
const AUDIO_FIELDS = new Set(["file", "model", "language", "prompt", "response_format", "temperature"]);

export type LlmConfig = ReturnType<typeof readConfig> & {
  upstreamUrl: string;
  upstreamKey: string;
  upstreamModel: string;
  limitAccount: number;
  limitDemo: number;
  /** Upper bound for max_tokens of one answer. */
  maxTokens: number;
  /** Tokens the instance may use over its lifetime (trials); without it there is no token budget. */
  tokenBudget?: number;
  /** Tokens one account may use per UTC day; defaults to a quarter of tokenBudget, without either there is none. */
  tokenAccount?: number;
  /** Reports of the mobile app go to this Telegram chat; without it there is no report route. */
  report?: { token: string; chat: string };
  /** Trial instances: the group directory that gives the company's domains login and model access. */
  directory?: Directory;
};

/** Errors name the variable, never its value, so the start log stays clean. */
export function readLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const positive = (name: string) => {
    const value = Number(required(env, name));
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  const upstreamUrl = required(env, "LLM_UPSTREAM_URL").replace(/\/+$/, "");
  if (!URL.canParse(upstreamUrl)) throw new Error("LLM_UPSTREAM_URL must be a URL");
  const tokenBudget = env.LLM_TOKEN_BUDGET?.trim() ? positive("LLM_TOKEN_BUDGET") : undefined;
  return {
    ...readConfig("LLM", env),
    upstreamUrl,
    upstreamKey: required(env, "LLM_UPSTREAM_KEY"),
    upstreamModel: required(env, "LLM_UPSTREAM_MODEL"),
    limitAccount: positive("LLM_LIMIT_ACCOUNT"),
    limitDemo: positive("LLM_LIMIT_DEMO"),
    maxTokens: env.LLM_MAX_TOKENS?.trim() ? positive("LLM_MAX_TOKENS") : MAX_TOKENS,
    tokenBudget,
    tokenAccount: env.LLM_TOKEN_LIMIT_ACCOUNT_DAY?.trim() ? positive("LLM_TOKEN_LIMIT_ACCOUNT_DAY") : tokenBudget && Math.ceil(tokenBudget / 4),
    report: readReport(env),
    directory: readDirectory(env),
  };
}

/** Both or neither: one alone is a mistake, named at the start. */
function readReport(env: NodeJS.ProcessEnv) {
  const token = env.LLM_REPORT_TELEGRAM_TOKEN?.trim();
  const chat = env.LLM_REPORT_TELEGRAM_CHAT?.trim();
  if (!token && !chat) return undefined;
  if (!token) throw new Error("LLM_REPORT_TELEGRAM_TOKEN is required with LLM_REPORT_TELEGRAM_CHAT");
  if (!chat) throw new Error("LLM_REPORT_TELEGRAM_CHAT is required with LLM_REPORT_TELEGRAM_TOKEN");
  return { token, chat };
}

/** The report the mobile app sends. Lengths in UTF-16 units, so twice the app's characters. */
const reportSchema = z.object({
  reason: z.enum(["Antwort unangemessen", "Fehler", "Sonstiges"]),
  text: z.string().max(4000),
  question: z.string().max(20_000),
  answer: z.string().max(20_000),
  model: z.string().max(200),
  app: z.string().max(200),
  server: z.string().max(300),
});
type Report = z.infer<typeof reportSchema>;

const cut = (text: string, length: number) => {
  const chars = Array.from(text.trim());
  return chars.length > length ? `${chars.slice(0, length - 1).join("")}…` : chars.join("");
};

/** What the person sent, on one line or indented, so it cannot pass for a line of the relay's own. */
const sent = (text: string, length: number) => cut(text, length).replace(/\s*\n\s*/g, "\n  ");

/** Plain text, no markup: nothing in it is read as formatting or a command. */
function reportMessage(report: Report, account: string) {
  const lines = [
    `Weldall-Demo: Problem gemeldet (${report.reason})`,
    `Konto: ${account}`,
    `Modell, App, Server: ${sent(`${report.model}, ${report.app}, ${report.server}`, 600)}`,
    ...(report.text.trim() ? [`Worte:\n  ${sent(report.text, 1000)}`] : []),
    `Frage:\n  ${sent(report.question, 800) || "(keine)"}`,
    `Antwort:\n  ${sent(report.answer, 2000)}`,
  ];
  return cut(lines.join("\n"), MESSAGE_LENGTH);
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
const badContent = () => refuse(400, "Nur Text, Bilder, Audio und Dateien, Medien nur als data:-URI, nie als Adresse.", "invalid_request_error", "invalid_content");
const modelNotFound = (model = MODEL) => refuse(404, `Hier gibt es nur das Modell "${model}".`, "invalid_request_error", "model_not_found");

function limited(limit: Limit, config: LlmConfig) {
  const message = {
    minute: `Höchstens ${PER_MINUTE} Anfragen pro Minute. Bitte kurz warten.`,
    concurrent: `Höchstens ${CONCURRENT} Anfragen gleichzeitig. Bitte warten, bis eine Antwort fertig ist.`,
    account: `Das Tageslimit von ${config.limitAccount} Anfragen für dieses Konto ist erreicht. Ab 0 Uhr UTC geht es weiter.`,
    tokens: `Das Tageslimit von ${config.tokenAccount} Tokens für dieses Konto ist erreicht. Ab 0 Uhr UTC geht es weiter.`,
    demo: "Das Tageslimit der Demo ist erreicht. Ab 0 Uhr UTC geht es weiter.",
    budget: "Das Token-Kontingent dieser Instanz ist aufgebraucht.",
  }[limit];
  return refuse(429, message, "rate_limit_error", "rate_limit_exceeded");
}

/** The body up to `max` bytes; null when it is larger, without reading the rest. */
async function readLimited(request: Request, max = MAX_BODY): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/**
 * Token counts from the last usage object in the tail of an answer, if any. Text from the model
 * cannot pose as one: its quotes are escaped inside a JSON string.
 */
function usage(text: string) {
  const last = (name: string) => [...text.matchAll(new RegExp(`"${name}":\\s*(\\d+)`, "g"))].at(-1)?.[1];
  const prompt = last("prompt_tokens");
  const completion = last("completion_tokens");
  return prompt === undefined ? {} : { prompt_tokens: Number(prompt), completion_tokens: completion === undefined ? undefined : Number(completion) };
}

const inline = (url: unknown) => typeof url === "string" && url.startsWith("data:");
type Part = Record<string, any>;
/** The content parts the apps send. Media only inline: the upstream would fetch a URL itself, from inside our network. */
const PARTS: Record<string, (part: Part) => boolean> = {
  text: (part) => typeof part.text === "string",
  image_url: (part) => inline(typeof part.image_url === "string" ? part.image_url : part.image_url?.url),
  input_audio: (part) => typeof part.input_audio?.data === "string",
  // A file_id would name a file stored at the upstream under our key.
  file: (part) => inline(part.file?.file_data) && part.file?.file_id === undefined,
};

/** True when every content is a string, null or a list of known parts, and no part has another *_url field. */
function knownContent(messages: unknown) {
  if (!Array.isArray(messages)) return true;
  return messages.every((message) => {
    const content = (message as { content?: unknown } | null)?.content;
    if (content === undefined || content === null || typeof content === "string") return true;
    if (!Array.isArray(content)) return false;
    return content.every((part: Part | null) => {
      if (!part || typeof part.type !== "string" || !Object.hasOwn(PARTS, part.type)) return false;
      return PARTS[part.type]!(part) && Object.keys(part).every((field) => !field.endsWith("_url") || field === part.type);
    });
  });
}

/** `charge`: the tokens counted when the answer carries no usage, e.g. when the client hangs up. */
type Prepared = { body: Uint8Array<ArrayBuffer>; type: string; charge: number };

export function createApp(
  config: LlmConfig,
  replay: ReplayStore,
  redis: RedisLike,
  options: { now?: () => Date; connectTimeoutMs?: number; idleTimeoutMs?: number; telegramUrl?: string } = {},
) {
  const now = options.now ?? (() => new Date());
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const upstreamAuth = { authorization: `Bearer ${config.upstreamKey}` };
  const slots = concurrency();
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

  const fetchModels = async () => {
    const response = await fetch(`${config.upstreamUrl}/models`, { headers: upstreamAuth, signal: AbortSignal.timeout(connectTimeoutMs) });
    if (!response.ok) throw new Error("upstream models unavailable");
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).map((model) => model.id);
  };
  // One answer serves every caller for MODELS_TTL, one failure for MODELS_FAILURE_TTL.
  let models: { until: number; ids: Promise<unknown[]> } | undefined;
  const upstreamModels = () => {
    if (!models || models.until <= Date.now()) {
      const entry = { until: Date.now() + MODELS_TTL, ids: fetchModels() };
      // A failure is kept briefly; callers handle it, and this catch keeps it from going unhandled.
      entry.ids.catch(() => void (entry.until = Date.now() + MODELS_FAILURE_TTL));
      models = entry;
    }
    return models.ids;
  };

  /** Adds the tokens of one answer to the instance's total and the account's day. */
  const charge = (subject: string, tokens: number) =>
    void chargeTokens(redis, subject, now(), tokens).catch(() => log({ event: "error", name: "token count failed" }));

  /** Sends one counted request upstream and streams the answer back unchanged. */
  async function forward(path: string, prepared: Prepared, subject: string, acct: string, release: () => void, started: number, headerTimeoutMs: number) {
    const abort = new AbortController();
    let timer = setTimeout(() => abort.abort(), headerTimeoutMs);
    let finished = false;
    let tail = "";
    const finish = (status: number, extra: Record<string, unknown> = {}) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      release();
      log({ event: "llm", acct, status, ms: Date.now() - started, ...extra });
    };
    /** Ends an answer that reached the client: counts its tokens, from usage or else the request's charge. */
    const settle = (status: number, extra: Record<string, unknown> = {}) => {
      if (finished) return;
      const used = usage(tail);
      const tokens = used.prompt_tokens === undefined ? prepared.charge : used.prompt_tokens + (used.completion_tokens ?? 0);
      if (tokens > 0) charge(subject, tokens);
      finish(status, { ...used, ...extra, tokens });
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
      // Our own time limit: the model may have worked on it, so it counts like an answer without usage.
      if (abort.signal.aborted && prepared.charge > 0) charge(subject, prepared.charge);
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
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        timer = setTimeout(() => abort.abort(), idleTimeoutMs);
        try {
          const chunk = await reader.read();
          clearTimeout(timer);
          if (chunk.done) {
            settle(upstream.status);
            controller.close();
            return;
          }
          tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-4096);
          controller.enqueue(chunk.value);
        } catch {
          settle(502, { broken: true });
          if (!type.startsWith("text/event-stream")) return controller.error(new Error("upstream stream failed"));
          const event = failure("Das Modell hat die Antwort abgebrochen.", "upstream_error", null);
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          controller.close();
        }
      },
      async cancel() {
        settle(upstream.status, { cancelled: true });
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
    if (!body) return done(refuse(413, "Die Anfrage ist größer als 8 MB.", "invalid_request_error", "request_too_large"));
    const prepared = await prepare(body, request.headers.get("content-type") ?? "");
    // Not instanceof: @hono/node-server replaces the global Response, so a refusal built here is no instance of it.
    if ("status" in prepared) return done(prepared);
    const release = slots.acquire(subject);
    let exceeded: Limit | null = release ? null : "concurrent";
    if (release) {
      try {
        exceeded = await countRequest(redis, subject, now(), { account: config.limitAccount, demo: config.limitDemo, tokenBudget: config.tokenBudget, tokenAccount: config.tokenAccount });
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
    return forward(path, prepared, subject, acct, release!, started, headerTimeoutMs);
  }

  app.post("/launcher/v1/weldall/key", weldall.protect({ scopes: [SCOPE] }), async (c) => {
    const auth = c.get("weldallAuth");
    // A model key belongs to a person; machine clients never get one.
    if (auth.identityType !== "user") return refuse(403, "Nur angemeldete Personen bekommen einen Modellschlüssel.", "invalid_request_error", "user_required");
    const key = `wd_${randomBytes(32).toString("base64url")}`;
    try {
      if (await countKey(redis, auth.subject, now())) {
        log({ event: "limit", acct: sha256(auth.subject).slice(0, 8), limit: "keys" });
        return refuse(429, `Höchstens ${KEYS_PER_HOUR} Schlüssel pro Stunde.`, "rate_limit_error", "rate_limit_exceeded");
      }
      await redis.set(`llm:key:${sha256(key)}`, auth.subject, { EX: KEY_TTL });
    } catch {
      return unavailable();
    }
    c.header("cache-control", "no-store");
    return c.json({ api_key: key });
  });

  // Reports of answers from the mobile app, beside the key route and protected like it: only people who may
  // fetch a key may report. GET tells the app the route is there.
  const report = config.report;
  if (report) {
    const telegramUrl = options.telegramUrl ?? "https://api.telegram.org";
    const protect = weldall.protect({ scopes: [SCOPE] });
    const userOnly = () => refuse(403, "Nur angemeldete Personen können melden.", "invalid_request_error", "user_required");
    app.get("/launcher/v1/weldall/report", protect, (c) => (c.get("weldallAuth").identityType === "user" ? c.body(null, 204) : userOnly()));
    app.post("/launcher/v1/weldall/report", protect, async (c) => {
      const auth = c.get("weldallAuth");
      if (auth.identityType !== "user") return userOnly();
      const acct = sha256(auth.subject).slice(0, 8);
      const raw = await readLimited(c.req.raw, MAX_REPORT);
      if (!raw) return refuse(413, "Die Meldung ist zu groß.", "invalid_request_error", "request_too_large");
      let parsed: Report;
      try {
        parsed = reportSchema.parse(JSON.parse(new TextDecoder().decode(raw)));
      } catch {
        return badRequest("Die Meldung hat nicht die erwartete Form.");
      }
      try {
        if (await countReport(redis, auth.subject, now())) {
          log({ event: "report", acct, status: 429 });
          return refuse(429, "Das Tageslimit für Meldungen ist erreicht.", "rate_limit_error", "rate_limit_exceeded");
        }
      } catch {
        return unavailable();
      }
      let sent = false;
      try {
        const response = await fetch(`${telegramUrl}/bot${report.token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: report.chat, text: reportMessage(parsed, auth.email ?? acct), link_preview_options: { is_disabled: true } }),
          signal: AbortSignal.timeout(connectTimeoutMs),
        });
        await response.body?.cancel().catch(() => {});
        sent = response.ok;
      } catch {
        // The error could carry the bot address with its token: nothing of it is logged or returned.
      }
      log({ event: "report", acct, status: sent ? 204 : 502 });
      return sent ? c.body(null, 204) : refuse(502, "Die Meldung konnte nicht zugestellt werden.", "upstream_error", null);
    });
  }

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
      if (!knownContent(body.messages)) return badContent();
      // Server-side tools (web search, MCP) would make the upstream fetch URLs; only the app's own functions pass.
      if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.every((tool) => tool?.type === "function")))
        return badRequest("Nur Werkzeuge vom Typ function.");
      const given = body.max_completion_tokens ?? body.max_tokens;
      // Allowlist: n, best_of, min_tokens, ignore_eos and other extensions would bypass the token cap.
      const forwarded: Record<string, unknown> = {};
      for (const field of CHAT_FIELDS) if (field in body) forwarded[field] = body[field];
      forwarded.model = config.upstreamModel;
      forwarded.max_tokens = typeof given === "number" && given > 0 ? Math.min(given, config.maxTokens) : config.maxTokens;
      // A stream carries usage only on request; the token budget needs it.
      if (forwarded.stream === true) forwarded.stream_options = { include_usage: true };
      // A token is at least one byte of text, so the byte count never undercounts the prompt.
      const fallback = Math.min(raw.length, MAX_PROMPT_TOKENS) + (forwarded.max_tokens as number);
      return { body: new TextEncoder().encode(JSON.stringify(forwarded)), type: "application/json", charge: fallback };
    }),
  );

  // The upstream sends headers only after the whole transcription, so the idle timeout also bounds processing.
  app.post("/v1/audio/transcriptions", (c) =>
    relay(c.req.raw, "/audio/transcriptions", idleTimeoutMs, async (body, type) => {
      let form: FormData;
      try {
        form = await new Response(body, { headers: { "content-type": type } }).formData();
      } catch {
        return badRequest("Die Anfrage ist kein gültiges Formular.");
      }
      // Each field once: the body goes upstream unchanged, and an upstream may read another copy than this check.
      const fields = [...form.keys()];
      if (new Set(fields).size !== fields.length || !fields.every((field) => AUDIO_FIELDS.has(field)) || !(form.get("file") instanceof Blob))
        return badRequest("Nur eine Datei und die Felder der OpenAI-Transkription.");
      if (form.get("model") !== WHISPER) return modelNotFound(WHISPER);
      try {
        if (!(await upstreamModels()).includes(WHISPER)) return refuse(404, "Diktat ist gerade nicht verfügbar.", "invalid_request_error", "model_not_found");
      } catch {
        return upstreamDown();
      }
      // Transcriptions are request-limited; they carry no token usage.
      return { body, type, charge: 0 };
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
  // model_missing: the upstream answers but no longer offers LLM_UPSTREAM_MODEL, so every chat fails.
  app.get("/health/upstream", async (c) => {
    let ids: unknown[];
    try {
      ids = await upstreamModels();
    } catch {
      return c.json({ status: "unavailable" }, 503);
    }
    return ids.includes(config.upstreamModel) ? c.json({ status: "ok" }) : c.json({ status: "model_missing" }, 503);
  });

  if (config.directory) registerDirectory(app, config.directory);

  app.notFound(() => refuse(404, "Nicht gefunden.", "invalid_request_error", "not_found"));
  // No error details: they could carry the upstream address.
  app.onError((error) => {
    log({ event: "error", name: error.name });
    return refuse(500, "Interner Fehler.", "server_error", null);
  });

  return { app, fetch: canonicalFetch(config.origin, app) };
}
