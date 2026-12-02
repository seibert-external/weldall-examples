export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { EX: number; NX?: true }): Promise<unknown>;
  incr(key: string): Promise<number>;
  ping(): Promise<unknown>;
}

export const PER_MINUTE = 60;
export const CONCURRENT = 2;
const DAY_TTL = 48 * 3600;
const MINUTE_TTL = 120;

export type Limit = "minute" | "account" | "demo" | "concurrent";

/**
 * Creates the counter with its expiry in one command (SET NX EX), then counts.
 * INCR keeps the expiry, so no counter can exist without one. Keys are scoped to
 * a minute or a day and expire well after that window, so a key never expires
 * between the two commands while it is still in use.
 */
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
  limits: { account: number; demo: number },
): Promise<Limit | null> {
  const iso = now.toISOString();
  const day = iso.slice(0, 10);
  if ((await count(redis, `llm:min:${iso.slice(0, 16)}:${subject}`, MINUTE_TTL)) > PER_MINUTE) return "minute";
  if ((await count(redis, `llm:day:${day}:${subject}`, DAY_TTL)) > limits.account) return "account";
  if ((await count(redis, `llm:day:${day}`, DAY_TTL)) > limits.demo) return "demo";
  return null;
}

/** In-process count of open upstream requests per account; there is one relay container. */
export function concurrency(max = CONCURRENT) {
  const active = new Map<string, number>();
  return {
    /** A release function, or null when the account is at its maximum. */
    acquire(subject: string): (() => void) | null {
      const open = active.get(subject) ?? 0;
      if (open >= max) return null;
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
