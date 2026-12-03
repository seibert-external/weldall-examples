import { createHash, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import type { Env } from "../shared/service.js";

/** The one group of a trial instance; bootstrap grants it weldall:login and llm-proxy:key. */
export const COMPANY_GROUP = {
  ou: "company",
  cn: "Company",
  description: "Everyone with an email address of the trial company's domains",
};

export type Directory = { token: string; domains: string[] };

/** Both or neither: trial instances set them, the live demo's relay does not. Errors name no value. */
export function readDirectory(env: NodeJS.ProcessEnv): Directory | undefined {
  const token = env.LLM_DIRECTORY_TOKEN?.trim();
  const domains = env.LLM_DIRECTORY_DOMAINS?.trim();
  if (!token && !domains) return undefined;
  if (!token || token.length < 32) throw new Error("LLM_DIRECTORY_TOKEN must contain at least 32 characters");
  if (!domains) throw new Error("LLM_DIRECTORY_DOMAINS is required with LLM_DIRECTORY_TOKEN");
  // Commas or whitespace, like Weldall's allowed email domains, which feed this list.
  return { token, domains: domains.toLowerCase().split(/[\s,]+/).filter(Boolean) };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Weldall group directory (adapter management-api-v1): every address of the company's domains is in
 * COMPANY_GROUP, nobody else is known. Weldall signs in only verified addresses of those domains and
 * asks here by address, so this maps a verified address to its group and never checks identity.
 * The address is its own username; Weldall's ids end at 191 characters.
 */
export function registerDirectory(app: Hono<Env>, directory: Directory) {
  const expected = digest(`Token ${directory.token}`);
  const member = (value: string) => {
    const email = value.trim().toLowerCase();
    const domain = /^[^@\s]+@([^@\s]+)$/.exec(email)?.[1];
    return email.length <= 191 && domain && directory.domains.includes(domain) ? email : null;
  };
  const user = (email: string) => ({ username: email, email, is_active: true });

  app.use("/api/management/*", async (c, next) => {
    if (!timingSafeEqual(digest(c.req.header("authorization") ?? ""), expected))
      return c.json({ detail: "Invalid provider credential" }, 401);
    c.header("cache-control", "no-store");
    await next();
  });
  app.get("/api/management/groups/", (c) => c.json([COMPANY_GROUP]));
  app.get("/api/management/groups/:id/", (c) =>
    c.req.param("id") === COMPANY_GROUP.ou ? c.json(COMPANY_GROUP) : c.json({ detail: "Group not found" }, 404),
  );
  app.get("/api/management/users/", (c) => {
    const email = member(c.req.query("mail") ?? "");
    return c.json(email ? [user(email)] : []);
  });
  app.get("/api/management/users/:username/", (c) => {
    const email = member(c.req.param("username"));
    return email ? c.json({ ...user(email), groups: [COMPANY_GROUP.ou] }) : c.json({ detail: "User not found" }, 404);
  });
}
