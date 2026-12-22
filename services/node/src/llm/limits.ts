export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { EX: number; NX?: true }): Promise<unknown>;
  incr(key: string): Promise<number>;
  incrBy(key: string, increment: number): Promise<number>;
  ping(): Promise<unknown>;
}

export const PER_MINUTE = 60;
export const CONCURRENT = 2;
export const REPORTS_PER_DAY = 20;
/** Of all accounts together: every report is a message to the operator. */
export const ALL_REPORTS_PER_DAY = 100;
export const KEYS_PER_HOUR = 20;
/** Tokens used over the instance's lifetime, against LLM_TOKEN_BUDGET. */
export const TOKENS = "llm:tokens";
const DAY_TTL = 48 * 3600;
const MINUTE_TTL = 120;
const HOUR_TTL = 2 * 3600;

export type Limit = "minute" | "account" | "tokens" | "demo" | "concurrent" | "budget";

/** Tokens one account used on a UTC day, against LLM_TOKEN_LIMIT_ACCOUNT_DAY. */
const accountTokens = (subject: string, now: Date) => `llm:tokens:${now.toISOString().slice(0, 10)}:${subject}`;

/** SET NX EX first, so no counter exists without an expiry; INCR keeps it. */
async function count(redis: RedisLike, key: string, ttl: number) {
  await redis.set(key, "0", { NX: true, EX: ttl });
  return redis.incr(key);
}

/**
 * Counts one model request and names the limit it exceeds, if any. Checked in
 * order so a refused request does not use up the shared demo budget. Throws
 * when Redis fails; the caller refuses then.
 */
export async function countRequest(
  redis: RedisLike,
  subject: string,
  now: Date,
  limits: { account: number; demo: number; tokenBudget?: number; tokenAccount?: number },
): Promise<Limit | null> {
  const iso = now.toISOString();
  const day = iso.slice(0, 10);
  if (limits.tokenBudget && Number((await redis.get(TOKENS)) ?? 0) >= limits.tokenBudget) return "budget";
  if (limits.tokenAccount && Number((await redis.get(accountTokens(subject, now))) ?? 0) >= limits.tokenAccount) return "tokens";
  if ((await count(redis, `llm:min:${iso.slice(0, 16)}:${subject}`, MINUTE_TTL)) > PER_MINUTE) return "minute";
  if ((await count(redis, `llm:day:${day}:${subject}`, DAY_TTL)) > limits.account) return "account";
  if ((await count(redis, `llm:day:${day}`, DAY_TTL)) > limits.demo) return "demo";
  return null;
}

/** Adds the tokens of one answer to the instance's total and the account's day. Throws when Redis fails. */
export async function chargeTokens(redis: RedisLike, subject: string, now: Date, tokens: number) {
  await redis.incrBy(TOKENS, tokens);
  const key = accountTokens(subject, now);
  await redis.set(key, "0", { NX: true, EX: DAY_TTL });
  await redis.incrBy(key, tokens);
}

/** In-process count of open upstream requests per account; there is one relay container. */
export function concurrency() {
  const active = new Map<string, number>();
  return {
    /** A release function, or null when the account is at its maximum. */
    acquire(subject: string): (() => void) | null {
      const open = active.get(subject) ?? 0;
      if (open >= CONCURRENT) return null;
      active.set(subject, open + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (active.get(subject) ?? 1) - 1;
        if (left > 0) active.set(subject, left);
        else active.delete(subject);
      };
    },
  };
}

/** Counts one report; true when it is over the day's limit of the account or of all. Throws when Redis fails. */
export async function countReport(redis: RedisLike, subject: string, now: Date): Promise<boolean> {
  const key = `llm:report:${now.toISOString().slice(0, 10)}`;
  return (await count(redis, `${key}:${subject}`, DAY_TTL)) > REPORTS_PER_DAY || (await count(redis, key, DAY_TTL)) > ALL_REPORTS_PER_DAY;
}

/** Counts one key issued to an account; true when it is over the hour's limit. Throws when Redis fails. */
export async function countKey(redis: RedisLike, subject: string, now: Date): Promise<boolean> {
  return (await count(redis, `llm:keys:${now.toISOString().slice(0, 13)}:${subject}`, HOUR_TTL)) > KEYS_PER_HOUR;
}
