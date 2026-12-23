import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { writeEnv } from "../scripts/generate-env.mjs";
import { generateTrialSecrets } from "../trial/generate-env.mjs";
import { DEMO_GROUPS, DEMO_SCOPES, TRIAL_GROUP, demoServices, encryptProviderToken, trialClientPolicy } from "../bootstrap/seed.mjs";

async function withEnv(run, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "weldall-demo-test-"));
  try {
    const path = join(dir, ".env");
    await writeEnv(path, options);
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("secret generation uses unique keys, safe mode, and refuses overwrite", async () =>
  withEnv(async (path) => {
    const content = await readFile(path, "utf8");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await assert.rejects(writeEnv(path), { code: "EEXIST" });
    assert.equal(await readFile(path, "utf8"), content);
    const privateKeys = [...content.matchAll(/_PRIVATE_JWK='(.+)'/g)].map((x) =>
      JSON.parse(x[1]),
    );
    assert.equal(new Set(privateKeys.map((x) => x.d)).size, 8);
    assert.equal(
      privateKeys.every((x) => x.crv === "P-256"),
      true,
    );
    assert.equal(/^\w+=$/m.test(content), false);
    const env = parseEnv(content);
    // Upstream accepts only base64url from at least 32 random bytes (43-128 chars).
    assert.match(env.WELDALL_SETUP_TOKEN, /^[A-Za-z0-9_-]{43,128}$/);
    assert.equal(env.WELDALL_SETUP_TOKEN.includes("="), false);
    assert.equal(Buffer.from(env.WELDALL_CREDENTIAL_ENCRYPTION_KEY, "base64").length, 32);
    assert.equal(Buffer.from(env.WELDALL_CONNECTOR_KEK, "base64").length, 32);
    assert.notEqual(env.WELDALL_CONNECTOR_KEK, env.WELDALL_CREDENTIAL_ENCRYPTION_KEY);
  }));

test("Compose pins Weldall 0.33.1 and drops removed login variables", async () => {
  const compose = await readFile(new URL("../compose.yaml", import.meta.url), "utf8");
  assert.match(
    compose,
    /&weldall-source https:\/\/github\.com\/seibert-external\/weldall\.git#b76cede2508169a00d32ad08eed5bf1c0f7bfeb7$/m,
  );
  for (const removed of [
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "WELDALL_BOOTSTRAP_ADMIN_EMAIL",
    "OAUTH_PROXY_SECRET",
    "ENABLE_DEV_LOGIN",
  ])
    assert.equal(compose.includes(removed), false, `${removed} must not be configured`);
  // Weldall's entrypoint requires the encryption key; /setup additionally needs the token.
  assert.ok(compose.includes("WELDALL_SETUP_TOKEN: ${WELDALL_SETUP_TOKEN:?Required}"));
  assert.ok(compose.includes("WELDALL_CREDENTIAL_ENCRYPTION_KEY: ${WELDALL_CREDENTIAL_ENCRYPTION_KEY:?Required}"));
  assert.ok(compose.includes("WELDALL_CONNECTOR_KEK: ${WELDALL_CONNECTOR_KEK:?Required}"));
  // The relay may be deployed before its upstream key is set; it refuses to start then.
  assert.ok(compose.includes("LLM_UPSTREAM_KEY: ${LLM_UPSTREAM_KEY:-}"));
  assert.ok(compose.includes("LLM_UPSTREAM_URL: ${LLM_UPSTREAM_URL:-}"));
});

test("Compose validates with generated non-live credentials and no host ports", async () =>
  withEnv(async (path) => {
    const result = spawnSync(
      "docker",
      ["compose", "--env-file", path, "config", "--quiet"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const compose = await readFile(
      new URL("../compose.yaml", import.meta.url),
      "utf8",
    );
    assert.equal(/^\s+ports:/m.test(compose), false);
    assert.equal(compose.includes("appendfsync always"), true);
    assert.equal(compose.includes("noeviction"), true);
  }));

test("local generator selects mock hosts, isolated Compose, CA trust and loopback ingress", async () =>
  withEnv(async (path) => {
    const env = parseEnv(await readFile(path, "utf8"));
    assert.equal(env.WELDALL_ISSUER, "https://weldall.seibert.localdev");
    assert.equal(env.CONTRACTS_ORIGIN, "https://contracts.seibert.localdev");
    assert.equal(env.CRM_ORIGIN, "https://crm.seibert.localdev");
    assert.equal(env.TICKETS_ORIGIN, "https://tickets.seibert.localdev");
    assert.equal(env.WIKI_ORIGIN, "https://wiki.seibert.localdev");
    assert.equal(env.MAIL_ORIGIN, "https://mail.seibert.localdev");
    assert.equal(env.PRAXIS_ORIGIN, "https://praxis.seibert.localdev");
    assert.equal(env.COMPOSE_PROJECT_NAME, "welall-cli-demo-local");
    const result = spawnSync("docker", ["compose", "--env-file", path, "config", "--format", "json"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout);
    assert.equal(config.name, "welall-cli-demo-local");
    assert.ok(config.services.postgres);
    assert.ok(config.services.bootstrap);
    assert.deepEqual(config.services.caddy.networks.default.aliases, [
      "weldall.seibert.localdev", "contracts.seibert.localdev", "crm.seibert.localdev",
      "tickets.seibert.localdev", "wiki.seibert.localdev", "mail.seibert.localdev",
      "praxis.seibert.localdev", "login.seibert.localdev",
    ]);
    assert.ok(config.services.dex.volumes.some(volume => volume.target === "/etc/dex/config.yaml" && volume.source.endsWith("dex/config.local.yaml") && volume.read_only));
    assert.ok(config.services.caddy.ports.every(port => port.host_ip === "127.0.0.1"));
    assert.equal(config.services.weldall.depends_on.postgres.condition, "service_healthy");
    for (const name of ["weldall", "contracts", "crm", "tickets", "wiki", "mail", "praxis"]) {
      const service = config.services[name];
      assert.equal(service.depends_on["local-trust"].condition, "service_completed_successfully");
      assert.ok(service.volumes.some(volume => volume.source === "local-ca" && volume.read_only));
      assert.ok(service.volumes.every(volume => volume.source !== "caddy-data"));
      assert.equal(service.ports, undefined);
    }
    assert.equal(config.services.contracts.environment.NODE_EXTRA_CA_CERTS, "/local-ca/root.crt");
    assert.equal(config.services.weldall.environment.NODE_EXTRA_CA_CERTS, "/local-ca/root.crt");
    assert.equal(config.services.crm.environment.NODE_EXTRA_CA_CERTS, "/local-ca/root.crt");
    assert.equal(config.services.mail.environment.SSL_CERT_FILE, "/local-ca/ca-bundle.crt");
    const caddy = await readFile(new URL("../Caddyfile", import.meta.url), "utf8");
    assert.ok(caddy.includes("login.seibert.localdev {"));
    for (const origin of [env.WELDALL_ISSUER, env.CONTRACTS_ORIGIN, env.CRM_ORIGIN, env.TICKETS_ORIGIN, env.WIKI_ORIGIN, env.MAIL_ORIGIN, env.PRAXIS_ORIGIN])
      assert.ok(caddy.includes(`${new URL(origin).hostname} {`));
  }, { local: true }));

test("--local CLI preserves existing production env and refuses local overwrite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "weldall-local-cli-"));
  try {
    const production = join(directory, ".env");
    await writeFile(production, "EXISTING_SECRET=keep-me\n", { mode: 0o600 });
    const script = fileURLToPath(new URL("../scripts/generate-env.mjs", import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: "utf8" });
    assert.equal(run("--local").status, 0);
    const local = join(directory, ".env.local");
    const first = await readFile(local, "utf8");
    assert.equal((await stat(local)).mode & 0o777, 0o600);
    assert.notEqual(run("--local").status, 0);
    assert.equal(await readFile(local, "utf8"), first);
    assert.equal(await readFile(production, "utf8"), "EXISTING_SECRET=keep-me\n");
    assert.notEqual(run("--invalid").status, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bootstrap credential format matches upstream AES-GCM envelope; group never grants admin", () => {
  assert.deepEqual(DEMO_SCOPES, [
    "weldall:login",
    "contracts:read",
    "crm:read",
    "tickets:read",
    "wiki:read",
    "mail:read",
    "llm-proxy:key",
  ]);
  assert.equal(DEMO_SCOPES.some((scope) => /administer|iac|statistics/.test(scope)), false);
  const key = Buffer.alloc(32, 3);
  const credential = encryptProviderToken(
    "provider-1",
    "x".repeat(64),
    key.toString("base64"),
  );
  const envelope = JSON.parse(credential.encryptedToken);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.nonce, "base64url"),
  );
  decipher.setAAD(Buffer.from("group-provider-token\0provider-1\x001"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  assert.equal(
    Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
      decipher.final(),
    ]).toString(),
    "x".repeat(64),
  );
  assert.equal(envelope.keyVersion, credential.encryptionKeyVersion);
  assert.throws(() =>
    encryptProviderToken("id", "short", key.toString("base64")),
  );
});

test("Dex pins its image by digest, reads secrets from env and keeps hashes out of git", async () => {
  const dockerfile = await readFile(new URL("../dex/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /^FROM ghcr\.io\/dexidp\/dex:v2\.46\.1@sha256:[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^COPY config\.yaml \/etc\/dex\/config\.yaml$/m);
  for (const name of ["config.yaml", "config.local.yaml"]) {
    const config = await readFile(new URL(`../dex/${name}`, import.meta.url), "utf8");
    for (const key of ["DEX_HASH_REVIEW", "DEX_HASH_MONITOR", "DEX_HASH_TEAM"])
      assert.ok(config.includes(`hashFromEnv: ${key}`));
    assert.ok(config.includes("idEnv: DEX_CLIENT_ID") && config.includes("secretEnv: DEX_CLIENT_SECRET"));
    assert.equal(/\$2[aby]\$/.test(config), false);
  }
  const env = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  assert.equal(/^DEX_HASH_\w+=./m.test(env), false);
  assert.equal(/^DEX_CLIENT_SECRET=./m.test(env), false);
});

test("the model relay is a resource with its own scope, held by every demo reader", () => {
  const origins = {
    WELDALL_ISSUER: "https://weldall.example.com",
    CONTRACTS_ORIGIN: "https://contracts.example.com",
    CRM_ORIGIN: "https://crm.example.com",
    TICKETS_ORIGIN: "https://tickets.example.com",
    WIKI_ORIGIN: "https://wiki.example.com",
    MAIL_ORIGIN: "https://mail.example.com",
    PRAXIS_ORIGIN: "https://praxis.example.com",
    LLM_ORIGIN: "https://llm.example.com",
  };
  const services = demoServices(origins);
  const llm = services.find((x) => x.key === "llm");
  assert.equal(llm.resourceIdentifier, "https://llm.example.com/launcher/v1/weldall");
  assert.equal(llm.scope, "llm-proxy:key");
  assert.equal(llm.skillDiscovery, false);
  const mail = services.find((x) => x.key === "mail");
  assert.equal(mail.resourceIdentifier, "https://mail.example.com/api");
  assert.equal(mail.scope, "mail:read");
  assert.equal(mail.skillDiscovery, true);
  assert.deepEqual(
    DEMO_GROUPS.filter((x) => x.scopes.includes("llm-proxy:key")).map((x) => x.id),
    ["demo-readers"],
  );
});

test("trial secrets: only those of Weldall, the relay and artifacts, fresh signing keys", () => {
  const secrets = generateTrialSecrets();
  assert.deepEqual(Object.keys(secrets).sort(), [
    "ARTIFACTS_DB_PASSWORD", "ARTIFACTS_SIGNING_KID", "ARTIFACTS_SIGNING_PRIVATE_JWK", "ARTIFACTS_SIGNING_PUBLIC_JWK",
    "ARTIFACTS_VIEW_TOKEN_SECRET", "BETTER_AUTH_SECRET", "DEMO_GROUP_PROVIDER_TOKEN", "LLM_SIGNING_KID", "LLM_SIGNING_PRIVATE_JWK", "LLM_SIGNING_PUBLIC_JWK",
    "POSTGRES_PASSWORD", "REDIS_PASSWORD", "WELDALL_CONNECTOR_KEK", "WELDALL_CREDENTIAL_ENCRYPTION_KEY",
    "WELDALL_SETUP_TOKEN", "WELDALL_SIGNING_KID", "WELDALL_SIGNING_PRIVATE_JWK", "WELDALL_SIGNING_PUBLIC_JWK",
  ]);
  const keys = Object.entries(secrets).filter(([name]) => name.endsWith("_PRIVATE_JWK"));
  assert.equal(new Set(keys.map(([, value]) => JSON.parse(value).d)).size, 3);
  assert.notDeepEqual(generateTrialSecrets(), secrets);
});

test("trial compose: server matches the pinned source and every variable is documented", async () => {
  const demo = await readFile(new URL("../compose.yaml", import.meta.url), "utf8");
  const trial = await readFile(new URL("../trial/compose.yaml", import.meta.url), "utf8");
  const readme = await readFile(new URL("../trial/README.md", import.meta.url), "utf8");
  // The bootstrap image carries the schema of the server source pinned in compose.yaml.
  const pinned = /Pinned to Weldall (\d+\.\d+\.\d+)/.exec(demo)[1];
  assert.match(trial, new RegExp(`seibertgroup/weldall:${pinned.replaceAll(".", "\\.")}@sha256:[0-9a-f]{64}$`, "m"));
  // Every image by digest: a moved tag cannot reach a running or new instance.
  const images = [...trial.matchAll(/(?:^\s+image: |&[a-z]+-image )([^*\s].*)$/gm)].map((x) => x[1]);
  assert.equal(images.length, 7);
  for (const image of images) assert.match(image, /@(sha256:[0-9a-f]{64}|\$\{DEMO_[A-Z]+_DIGEST:\?[^}]+\})$/, image);
  assert.equal(/^\s+build:/m.test(trial), false);
  assert.equal(/dex|caddy/i.test(trial.replace(/^\s*#.*$/gm, "")), false);
  // No demo company: Weldall, the relay, artifacts and what they need.
  const services = [...trial.split(/^services:$/m)[1].split(/^volumes:$/m)[0].matchAll(/^  ([a-z-]+):$/gm)].map((x) => x[1]);
  assert.deepEqual(services, ["postgres", "redis", "weldall", "llm", "reporter", "artifacts", "artifacts-db", "bootstrap"]);
  // On the internet, with companies we do not know: nothing is public.
  for (const line of ['ARTIFACTS_LINK_SHARING: "off"', 'ARTIFACTS_COMPANY_SHARING: "off"', "ARTIFACTS_FEATURES: -app-media", "&& Header(`Sec-Fetch-Dest`, `document`)"]) assert.ok(trial.includes(line), line);
  assert.match(trial, /command: \[node, bootstrap\/run\.mjs, trial\]/);
  // The relay's directory serves exactly the domains the login provider admits.
  assert.ok(trial.includes("LLM_DIRECTORY_DOMAINS: ${WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS:?Required}"));
  assert.deepEqual(TRIAL_GROUP, { id: "company", scopes: ["weldall:login", "llm-proxy:key", "artifacts:read", "artifacts:write"] });
  const variables = new Set([...trial.matchAll(/\$\{([A-Z0-9_]+)/g)].map((x) => x[1]));
  for (const name of variables) {
    // Signing variables are documented once as <S>_SIGNING_*.
    const signing = /^([A-Z]+)_(SIGNING_(?:KID|PUBLIC_JWK|PRIVATE_JWK))$/.exec(name);
    const documented = signing
      ? readme.includes(`\`<S>_${signing[2]}\``) && readme.includes(signing[1])
      : readme.includes(`\`${name}\``);
    assert.ok(documented, `${name} is missing from trial/README.md`);
  }
});

test("trial routers: every own router and rate limit follows the TLS and hops switches", async () => {
  const trial = await readFile(new URL("../trial/compose.yaml", import.meta.url), "utf8");
  const routers = [...trial.matchAll(/traefik\.http\.routers\.([^.]+)\.rule=/g)].map((x) => x[1]);
  assert.equal(routers.length, 5);
  for (const router of routers) {
    assert.ok(trial.includes(`traefik.http.routers.${router}.entrypoints=http,https\n`), router);
    assert.ok(trial.includes(`traefik.http.routers.${router}.tls=\${TRIAL_TRAEFIK_TLS:-false}\n`), router);
  }
  const depths = [...trial.matchAll(/ipstrategy\.depth=(.*)$/gm)].map((x) => x[1]);
  assert.deepEqual(depths, ["${TRIAL_EDGE_HOPS:-1}", "${TRIAL_EDGE_HOPS:-1}"]);
});

test("trial client policy: provider weldall, relay key route and host, relay model", async () => {
  // A trial has no demo origins.
  const env = { WELDALL_ISSUER: "https://acme.trial.example", LLM_ORIGIN: "https://acme-llm.trial.example" };
  assert.deepEqual(trialClientPolicy(env), {
    version: 1,
    modelKey: { url: "https://acme-llm.trial.example/launcher/v1/weldall/key", hosts: ["acme-llm.trial.example"] },
    models: { provider: "weldall", allowed: [{ name: "weldall-demo", context_limit: 128000, supports_vision: true }] },
  });
  const demo = await readFile(new URL("../compose.yaml", import.meta.url), "utf8");
  assert.equal(demo.includes("run.mjs, trial"), false, "the live demo's policy comes from IaC");
});

test("trial compose: each service masks every instance secret it does not use", async () => {
  const { parse } = await import("yaml");
  const text = await readFile(new URL("../trial/compose.yaml", import.meta.url), "utf8");
  const readme = await readFile(new URL("../trial/README.md", import.meta.url), "utf8");
  const compose = parse(text, { merge: true });
  const masked = Object.keys(compose["x-no-secrets"]);
  // Every secret of the variable table, the signing keys once per service.
  const secrets = [...readme.matchAll(/^\| `([^`]+)` \| yes \|/gm)]
    .flatMap(([, name]) => (name.startsWith("<S>_") ? ["WELDALL", "LLM", "ARTIFACTS"].map((s) => name.replace("<S>", s)) : [name]));
  assert.ok(secrets.length > 10);
  for (const name of secrets) assert.ok(masked.includes(name), `${name} is not in x-no-secrets`);
  for (const [service, { environment }] of Object.entries(compose.services))
    for (const name of masked) assert.ok(Object.hasOwn(environment, name), `${service} does not set ${name}`);
});
