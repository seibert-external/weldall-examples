import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { COMPANY_GROUP, readDirectory, registerDirectory } from "../src/llm/directory.js";
import type { Env } from "../src/shared/service.js";

const TOKEN = "t".repeat(40);
const app = new Hono<Env>();
registerDirectory(app, readDirectory({ LLM_DIRECTORY_TOKEN: TOKEN, LLM_DIRECTORY_DOMAINS: " Acme.de, acme.com " })!);
const get = async (path: string, token = TOKEN) => {
  const response = await app.request(`https://acme-llm.weldall.example.com/api/management${path}`, { headers: { authorization: `Token ${token}` } });
  return { status: response.status, body: await response.json() };
};

test("directory: the company's domains are in the company group, nobody else is known", async () => {
  assert.deepEqual((await get("/groups/")).body, [COMPANY_GROUP]);
  assert.deepEqual((await get("/groups/company/")).body, COMPANY_GROUP);
  assert.equal((await get("/groups/other/")).status, 404);

  const found = await get(`/users/?mail=${encodeURIComponent(" Bob@Acme.de ")}`);
  assert.deepEqual(found.body, [{ username: "bob@acme.de", email: "bob@acme.de", is_active: true }]);
  assert.deepEqual((await get(`/users/${encodeURIComponent("bob@acme.de")}/`)).body, {
    username: "bob@acme.de", email: "bob@acme.de", is_active: true, groups: ["company"],
  });
  assert.equal((await get("/users/?mail=eve%40acme.com")).body.length, 1, "every listed domain");

  for (const foreign of ["eve@other.de", "eve@sub.acme.de", "eve@acme.de.evil.test", "eve@x@acme.de", "acme.de", ""]) {
    assert.deepEqual((await get(`/users/?mail=${encodeURIComponent(foreign)}`)).body, [], foreign);
    assert.equal((await get(`/users/${encodeURIComponent(foreign || "x")}/`)).status, 404, foreign);
  }
  assert.deepEqual((await get(`/users/?mail=${"a".repeat(190)}%40acme.de`)).body, [], "longer than Weldall's ids");
});

test("directory: only Weldall's token reads it", async () => {
  assert.equal((await get("/groups/", "wrong")).status, 401);
  assert.equal((await get("/users/?mail=bob%40acme.de", "")).status, 401);
  const response = await app.request("https://x/api/management/groups/");
  assert.equal(response.status, 401);
});

test("directory config: both or neither, the token long enough, no value in errors", () => {
  assert.equal(readDirectory({}), undefined);
  assert.throws(() => readDirectory({ LLM_DIRECTORY_TOKEN: TOKEN }), /LLM_DIRECTORY_DOMAINS/);
  assert.throws(() => readDirectory({ LLM_DIRECTORY_DOMAINS: "acme.de" }), /LLM_DIRECTORY_TOKEN/);
  assert.throws(() => readDirectory({ LLM_DIRECTORY_TOKEN: "short", LLM_DIRECTORY_DOMAINS: "acme.de" }), (e: Error) => !e.message.includes("short"));
});
