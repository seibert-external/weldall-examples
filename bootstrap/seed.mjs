import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

// The public group reads every company demo system and may use the model relay, whose daily limits
// bound the cost. Not the dental practice; never administration or IaC.
export const DEMO_SCOPES = ["weldall:login", "contracts:read", "crm:read", "tickets:read", "wiki:read", "mail:read", "llm-proxy:key"];
export const DEMO_SERVICES = [
  { key: "contracts", name: "Vertragsregister", env: "CONTRACTS_ORIGIN" },
  { key: "crm", name: "CRM", env: "CRM_ORIGIN" },
  { key: "tickets", name: "Ticketsystem", env: "TICKETS_ORIGIN" },
  { key: "wiki", name: "Wiki", env: "WIKI_ORIGIN" },
  // Also serves the Token-authenticated group directory.
  { key: "mail", name: "Postfach", env: "MAIL_ORIGIN", groupProvider: true },
  // Customer demos only: readable by the praxis-demo group, not by demo-readers.
  { key: "praxis", name: "Praxisverwaltung", env: "PRAXIS_ORIGIN" },
  // The mobile app's model relay: only the key route, no skills.
  {
    key: "llm",
    name: "Modell",
    env: "LLM_ORIGIN",
    scope: "llm-proxy:key",
    scopeDescription: "Fetch a personal model key for the mobile app",
    path: "/launcher/v1/weldall",
    skillDiscovery: false,
  },
];
// Groups from the demo directory and the scopes each one gets.
export const DEMO_GROUPS = [
  { id: "demo-readers", scopes: DEMO_SCOPES },
  { id: "praxis-demo", scopes: ["praxis:read"] },
];
const actor = "weldall-demo-bootstrap";

function origin(value) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.origin !== value ||
    url.username ||
    url.password
  )
    throw new Error(
      "Demo origins must be HTTPS origins without trailing slashes",
    );
  return value;
}

export function encryptProviderToken(id, token, encodedKey) {
  const key = Buffer.from(encodedKey, "base64");
  if (key.length !== 32)
    throw new Error("Credential encryption key must contain 32 bytes");
  if (!token || token.length < 32)
    throw new Error("Group provider token must contain at least 32 characters");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`group-provider-token\0${id}\0${1}`));
  const ciphertext = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);
  return {
    encryptedToken: JSON.stringify({
      version: 1,
      algorithm: "A256GCM",
      keyVersion: 1,
      nonce: nonce.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
    }),
    encryptionKeyVersion: 1,
  };
}

function assertOwned(row, identity) {
  if (row && row.createdBy !== actor)
    throw new Error(`Refusing to replace non-demo object: ${identity}`);
}

// Scope and path default to the read-only demo API; the relay overrides both.
function resolveService(service, env) {
  const serviceOrigin = origin(env[service.env]);
  const path = service.path ?? "/api";
  return {
    ...service,
    origin: serviceOrigin,
    scope: service.scope ?? `${service.key}:read`,
    scopeDescription: service.scopeDescription ?? `Read fictional ${service.key} demo data`,
    path,
    resourceIdentifier: `${serviceOrigin}${path}`,
    skillDiscovery: service.skillDiscovery ?? true,
  };
}

export function demoServices(env) {
  return DEMO_SERVICES.map((service) => resolveService(service, env));
}

/** Weldall Artifacts in a trial. All four scopes: clients hide its tools when one a tool declares is missing. */
export function artifactsService(env) {
  const service = resolveService({ key: "artifacts", name: "Artefakte", env: "ARTIFACTS_ORIGIN", path: "/api/agent" }, env);
  return {
    ...service,
    scopes: [
      { key: "artifacts:read", description: "Read artifacts" },
      { key: "artifacts:write", description: "Create and change artifacts" },
      { key: "artifacts:link", description: "Open a link for everyone" },
      { key: "artifacts:publish", description: "Share with groups of the company" },
    ],
    prefixes: [service.resourceIdentifier, `${service.origin}/api/mcp`],
  };
}

const relayService = (env) => resolveService(DEMO_SERVICES.find((service) => service.key === "llm"), env);

// The desktop app's provider `weldall` takes its key route and models from the default client
// policy and sends chats to the route's origin plus /v1/chat/completions. Trials seed it; the
// live demo sets its policy through IaC instead.
// The model name is the relay's MODEL in services/node/src/llm/app.ts.
export function trialClientPolicy(env) {
  const relay = relayService(env);
  return {
    version: 1,
    modelKey: { url: `${relay.resourceIdentifier}/key`, hosts: [new URL(relay.origin).hostname] },
    models: {
      provider: "weldall",
      allowed: [{ name: "weldall-demo", context_limit: 128000, supports_vision: true }],
    },
  };
}

export async function seedDemo(db, env) {
  const services = demoServices(env);
  if (
    new Set([origin(env.WELDALL_ISSUER), ...services.map((x) => x.origin)])
      .size !== services.length + 1
  )
    throw new Error("Weldall and every API require distinct public origins");
  const providerOrigin = services.find((x) => x.groupProvider).origin;
  const providerId = "weldall-demo-provider";
  const credential = encryptProviderToken(
    providerId,
    env.DEMO_GROUP_PROVIDER_TOKEN,
    env.WELDALL_CREDENTIAL_ENCRYPTION_KEY,
  );
  return db.$transaction(async (tx) => {
    await lockConfiguration(tx);
    for (const service of services) await seedResource(tx, service);
    await upsertProvider(tx, {
      id: providerId,
      key: "demo-readers",
      name: "Public demo readers",
      baseUrl: providerOrigin,
      credential,
    });
    for (const group of DEMO_GROUPS) {
      const ids = [];
      for (const key of group.scopes)
        ids.push((await tx.scope.findUniqueOrThrow({ where: { key } })).id);
      await assignGroup(tx, providerId, group.id, ids);
    }
  });
}

/** Both upstream configuration locks, in the order admin, IaC and the seed share. */
async function lockConfiguration(tx) {
  // Match upstream domain/configuration.ts.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(49350618)`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(49350617)`;
}

/** One resource with its scopes and request prefixes: usually one of each, artifacts has more. */
async function seedResource(tx, service) {
  const scopeIds = [];
  for (const { key, description } of service.scopes ?? [{ key: service.scope, description: service.scopeDescription }]) {
    assertOwned(await tx.scope.findUnique({ where: { key } }), key);
    const scope = await tx.scope.upsert({
      where: { key },
      create: { key, description, createdBy: actor, updatedBy: actor },
      update: {},
    });
    scopeIds.push(scope.id);
  }
  const prefixes = service.prefixes ?? [service.resourceIdentifier];
  const current = await tx.downstreamResource.findUnique({
    where: { key: service.key },
    include: { scopes: true, requestPrefixes: true },
  });
  assertOwned(current, service.key);
  if (current && current.resourceIdentifier !== service.resourceIdentifier)
    throw new Error(`Resource identity changed for ${service.key}; explicitly replace the resource before changing its origin`);
  const desired = {
    name: service.name,
    resourceIdentifier: service.resourceIdentifier,
    authorizationServer: service.origin,
    downstreamClientId: `weldall-cli-at-${service.key}`,
    enabled: true,
    skillDiscoveryEnabled: service.skillDiscovery,
  };
  const changed =
    current &&
    (Object.entries(desired).some(
      ([key, value]) => current[key] !== value,
    ) ||
      current.scopes.length !== scopeIds.length ||
      current.scopes.some(({ scopeId }) => !scopeIds.includes(scopeId)) ||
      current.requestPrefixes.length !== prefixes.length ||
      current.requestPrefixes.some(({ urlPrefix }) => !prefixes.includes(urlPrefix)));
  const resource = await tx.downstreamResource.upsert({
    where: { key: service.key },
    create: {
      key: service.key,
      ...desired,
      createdBy: actor,
      updatedBy: actor,
    },
    update: changed
      ? { ...desired, version: { increment: 1 }, updatedBy: actor }
      : {},
  });
  await tx.resourceScope.deleteMany({
    where: { resourceId: resource.id, scopeId: { notIn: scopeIds } },
  });
  for (const scopeId of scopeIds)
    await tx.resourceScope.upsert({
      where: { resourceId_scopeId: { resourceId: resource.id, scopeId } },
      create: { resourceId: resource.id, scopeId },
      update: {},
    });
  await tx.resourceRequestPrefix.deleteMany({
    where: {
      resourceId: resource.id,
      urlPrefix: { notIn: prefixes },
    },
  });
  const foreignPrefixes = await tx.resourceRequestPrefix.findMany({
    where: { resourceId: { not: resource.id } },
  });
  // Each of our prefixes overlaps /, itself and every descendant of it.
  // Compare path segments, not string startsWith (which matches /api2).
  const overlaps = foreignPrefixes.some(({ urlPrefix }) => {
    const url = new URL(urlPrefix);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return url.origin === service.origin &&
      prefixes.some((prefix) => {
        const own = new URL(prefix).pathname;
        return path === "/" || path === own || path.startsWith(`${own}/`);
      });
  });
  if (overlaps)
    throw new Error("Request prefix overlaps another resource");
  for (const urlPrefix of prefixes)
    await tx.resourceRequestPrefix.upsert({
      where: { urlPrefix },
      create: { resourceId: resource.id, urlPrefix, createdBy: actor },
      update: {},
    });
  // refreshDueCatalogs only sweeps existing rows, including on first deploy.
  if (service.skillDiscovery)
    await tx.discoveredSkillCatalog.upsert({
      where: { resourceId: resource.id },
      create: { resourceId: resource.id, nextRefreshAt: new Date(0) },
      update: { nextRefreshAt: new Date(0) },
    });
}

/** The group directory Weldall asks for memberships; refuses to take over a foreign one. */
async function upsertProvider(tx, { id, key, name, baseUrl, credential }) {
  assertOwned(await tx.groupProvider.findUnique({ where: { key } }), key);
  const existing = await tx.groupProvider.findUnique({ where: { id } });
  assertOwned(existing, id);
  if (existing && existing.key !== key) throw new Error("Group provider ID conflict");
  await tx.groupProvider.upsert({
    where: { id },
    create: {
      id,
      key,
      name,
      adapterType: "management-api-v1",
      baseUrl,
      enabled: true,
      ...credential,
      createdBy: actor,
      updatedBy: actor,
    },
    update: {
      baseUrl,
      enabled: true,
      ...credential,
      version: { increment: 1 },
      updatedBy: actor,
    },
  });
}

// Trial instances: the relay's directory puts every address of the company's domains in this group.
export const TRIAL_GROUP = { id: "company", scopes: ["weldall:login", "llm-proxy:key", "artifacts:read", "artifacts:write"] };

/**
 * Trial instances: no demo company. Registers the model relay and artifacts on every run and, once,
 * the defaults: the relay as group directory, its group `company` with login, model access and
 * artifacts, and the client policy. Weldall signs in only verified addresses of WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS;
 * the directory serves the same domains. Connectors from TRIAL_CONNECTORS on every run, each once.
 * The connector skills belong to the once-only defaults, so a skill the admin deleted stays deleted.
 */
export async function seedTrial(db, env) {
  const relay = relayService(env);
  const artifacts = artifactsService(env);
  if (new Set([origin(env.WELDALL_ISSUER), relay.origin, artifacts.origin]).size !== 3)
    throw new Error("Weldall, the model relay and artifacts require distinct public origins");
  const providerId = "weldall-trial-company";
  const credential = encryptProviderToken(providerId, env.DEMO_GROUP_PROVIDER_TOKEN, env.WELDALL_CREDENTIAL_ENCRYPTION_KEY);
  const connectors = parseTrialConnectors(env.TRIAL_CONNECTORS, env.WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS);
  return db.$transaction(async (tx) => {
    await lockConfiguration(tx);
    await seedResource(tx, relay);
    await seedResource(tx, artifacts);
    await seedConnectors(tx, connectors, env.WELDALL_CREDENTIAL_ENCRYPTION_KEY);
    // Defaults are written once, together: Weldall creates the row on its first start with no
    // policy. A policy, directory or group the admin changed since (admin UI, IaC) stays.
    const settings = await tx.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
    if (settings.policy !== null) return;
    await upsertProvider(tx, { id: providerId, key: "company", name: "Trial company", baseUrl: relay.origin, credential });
    await seedSkills(tx, trialSkills());
    const ids = [];
    for (const key of TRIAL_GROUP.scopes) ids.push((await tx.scope.findUniqueOrThrow({ where: { key } })).id);
    await assignGroup(tx, providerId, TRIAL_GROUP.id, ids);
    await tx.cliSettings.update({
      where: { id: "default" },
      data: { policy: trialClientPolicy(env), version: { increment: 1 }, updatedBy: actor },
    });
  });
}

/**
 * Has Weldall fetch the artifacts skills now. It fetches due catalogs after a request, so without this the
 * first question of a trial would find none. Not fatal: later requests fetch them as well.
 */
export async function fetchArtifactsSkills(db, { url = "http://weldall:3000", tries = 20, waitMs = 3000 } = {}) {
  const where = { resource: { key: "artifacts" } };
  for (let i = 0; i < tries; i++) {
    // The route answers 404; Weldall sweeps the due catalogs after every request to it.
    await fetch(`${url}/api/trpc/sweep`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const catalog = await db.discoveredSkillCatalog.findFirst({ where });
    if (catalog?.lastSuccessfulRefreshAt) return true;
    // A failure waits before the next try; the proxy may route the new host a moment later.
    await db.discoveredSkillCatalog.updateMany({ where, data: { nextRefreshAt: new Date(0) } });
  }
  return false;
}

// Grants exactly `scopeIds` to one directory group, never administration or IaC.
// No email grants touched.
async function assignGroup(tx, providerId, groupId, scopeIds) {
  const groupWhere = { providerId_groupId: { providerId, groupId } };
  const currentAssignment = await tx.groupScopeAssignment.findUnique({
    where: groupWhere,
    include: { grants: true },
  });
  assertOwned(currentAssignment, `${groupId} assignment`);
  const grantsChanged = currentAssignment &&
    (currentAssignment.grants.length !== scopeIds.length ||
      currentAssignment.grants.some(({ scopeId }) => !scopeIds.includes(scopeId)));
  const assignment = await tx.groupScopeAssignment.upsert({
    where: groupWhere,
    create: { providerId, groupId, createdBy: actor, updatedBy: actor },
    update: grantsChanged ? { version: { increment: 1 }, updatedBy: actor } : {},
  });
  await tx.groupScopeGrant.deleteMany({
    where: { assignmentId: assignment.id, scopeId: { notIn: scopeIds } },
  });
  for (const scopeId of scopeIds)
    await tx.groupScopeGrant.upsert({
      where: { assignmentId_scopeId: { assignmentId: assignment.id, scopeId } },
      create: { assignmentId: assignment.id, scopeId, createdBy: actor },
      update: {},
    });
}

// Scopes Weldall offers for Microsoft in this version: every optional delegated permission except
// Sites.Selected, which Weldall refuses next to the *.All permissions that reach every site. The app
// registration must have exactly these consented. Sorted, as Weldall stores them.
export const MICROSOFT_SCOPES = [
  "Calendars.Read", "Calendars.ReadWrite", "Channel.ReadBasic.All", "ChannelMessage.Read.All",
  "Chat.Read", "Files.Read", "Files.Read.All", "Files.ReadWrite", "Files.ReadWrite.All",
  "Mail.Read", "Mail.ReadWrite", "Mail.Send", "OnlineMeetingTranscript.Read.All",
  "OnlineMeetings.Read", "Sites.Read.All", "Tasks.Read", "Tasks.ReadWrite", "Team.ReadBasic.All",
];
// Scopes Weldall offers for Atlassian MCP.
export const ATLASSIAN_MCP_SCOPES = [
  "delete:jira:agent-interface", "manage:jira:agent-interface", "read:confluence:agent-interface",
  "read:jira:agent-interface", "search:confluence:agent-interface", "search:jira:agent-interface",
  "write:confluence:agent-interface", "write:jira:agent-interface",
];
// Trials preselect writing so testers try the full workflow in Jira and Confluence.
export const ATLASSIAN_MCP_DEFAULT_SCOPES = [
  "read:confluence:agent-interface", "read:jira:agent-interface",
  "search:confluence:agent-interface", "search:jira:agent-interface",
  "write:confluence:agent-interface", "write:jira:agent-interface",
];
// Classic Atlassian OAuth 2.0 (3LO) scopes for reading, searching and writing in Jira and Confluence;
// no project or global administration. Sorted, as Weldall stores them; offline_access and read:me are implied.
export const ATLASSIAN_SCOPES = [
  "read:confluence-content.all", "read:confluence-space.summary", "read:confluence-user", "read:jira-user",
  "read:jira-work", "search:confluence", "write:confluence-content", "write:jira-work",
];
// Trials preselect reading and searching only.
export const ATLASSIAN_DEFAULT_SCOPES = [
  "read:confluence-content.all", "read:confluence-space.summary", "read:confluence-user", "read:jira-user",
  "read:jira-work", "search:confluence",
];
// Scopes Weldall offers for Google except BigQuery and Google Ads, which act on company datasets and
// ad spend rather than a person's own work, and except gmail.modify and full calendar, which no task
// needs beyond the narrower scopes. Sorted, as Weldall stores them; the required identity scopes are implied.
const google = "https://www.googleapis.com/auth/";
export const GOOGLE_SCOPES = [
  "calendar.events", "calendar.readonly", "chat.messages.create", "chat.messages.readonly",
  "chat.spaces.readonly", "documents", "drive.file", "drive.readonly", "gmail.readonly",
  "gmail.send", "spreadsheets", "tasks",
].map((scope) => google + scope);
// Trials preselect reading mail and files plus editing events, documents and sheets.
export const GOOGLE_DEFAULT_SCOPES = [
  "calendar.events", "calendar.readonly", "documents", "drive.readonly", "gmail.readonly", "spreadsheets",
].map((scope) => google + scope);
// Fields each type takes besides `type`, sorted.
// Microsoft: tenantId is the tester's own Entra tenant; clientId and clientSecret belong to the
// operator's multi-tenant app. People of the tester's tenant connect once their admin consented.
// Atlassian and Google: clientId and clientSecret belong to the operator's app; redirectUri is the
// operator's callback that forwards to this instance.
const TRIAL_CONNECTOR_FIELDS = {
  atlassian: ["clientId", "clientSecret", "redirectUri"],
  "atlassian-mcp": [],
  google: ["clientId", "clientSecret", "redirectUri"],
  microsoft: ["clientId", "clientSecret", "tenantId"],
};
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Weldall's domain format for login domains.
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * TRIAL_CONNECTORS as a list of connectors; errors name the problem, never a value. Atlassian and Google take the
 * company domains (WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS, parsed as Weldall does), so only
 * accounts of the company connect through the operator's app.
 */
export function parseTrialConnectors(value = "[]", emailDomains = "") {
  const fail = (problem) => {
    throw new Error(`TRIAL_CONNECTORS ${problem}`);
  };
  let entries;
  try {
    entries = JSON.parse(value);
  } catch {
    fail("must be valid JSON");
  }
  if (!Array.isArray(entries)) fail("must be a JSON array");
  const seen = new Set();
  return entries.map((entry, index) => {
    const at = `entry ${index}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) fail(`${at} must be an object`);
    const { type, ...fields } = entry;
    if (!Object.hasOwn(TRIAL_CONNECTOR_FIELDS, type))
      fail(`${at} has an unknown type; use atlassian, atlassian-mcp, google or microsoft`);
    if (seen.has(type)) fail(`${at} repeats type ${type}`);
    seen.add(type);
    const expected = TRIAL_CONNECTOR_FIELDS[type];
    if (Object.keys(fields).sort().join() !== expected.join())
      fail(`${at} (${type}) takes exactly the fields ${["type", ...expected].join(", ")}`);
    if (type === "atlassian-mcp") return { type };
    const clientSecret = typeof fields.clientSecret === "string" ? fields.clientSecret.trim() : "";
    if (!clientSecret || clientSecret.length > 10_000)
      fail(`${at} (${type}) clientSecret must be a non-empty string of at most 10000 characters`);
    if (type === "atlassian" || type === "google") {
      const clientId = typeof fields.clientId === "string" ? fields.clientId.trim() : "";
      if (!clientId || clientId.length > 500)
        fail(`${at} (${type}) clientId must be a non-empty string of at most 500 characters`);
      const redirectUri = typeof fields.redirectUri === "string" ? fields.redirectUri.trim() : "";
      if (!URL.canParse(redirectUri) || new URL(redirectUri).protocol !== "https:" || redirectUri.length > 2000)
        fail(`${at} (${type}) redirectUri must be an https URL of at most 2000 characters`);
      const allowedEmailDomains = [...new Set(emailDomains.toLowerCase().split(/[\s,]+/).filter(Boolean))];
      if (!allowedEmailDomains.length || allowedEmailDomains.length > 50 || !allowedEmailDomains.every((x) => DOMAIN.test(x)))
        fail(`${at} (${type}) needs WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS with 1 to 50 valid domains`);
      return { type, clientId, clientSecret, redirectUri, allowedEmailDomains };
    }
    // Normalized as Weldall accepts them: trimmed, GUIDs lowercased.
    const guid = (name) => {
      const id = typeof fields[name] === "string" ? fields[name].trim().toLowerCase() : "";
      if (!GUID.test(id)) fail(`${at} (${type}) ${name} must be a GUID`);
      return id;
    };
    const tenantId = guid("tenantId");
    const clientId = guid("clientId");
    return { type, tenantId, clientId, clientSecret };
  });
}

/**
 * Weldall's sealing format for connector client secrets. Separate from encryptProviderToken because
 * Weldall uses a different purpose and format for connector secrets.
 */
export function seal(id, value, encodedKey) {
  const key = Buffer.from(encodedKey ?? "", "base64");
  if (key.length !== 32 || key.toString("base64") !== encodedKey)
    throw new Error("Credential encryption key must be canonical base64 of 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`weldall-login:v1:connector-provider-secrets:${id}`));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), encrypted.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** The rows and audit operations Weldall's save path creates; the client secret only sealed. */
export function connectorRows(connectors, encodedKey) {
  return connectors.map(({ type, clientSecret, tenantId, clientId, redirectUri, allowedEmailDomains }) => {
    // As Weldall does: a random UUID id, and the secret sealed as JSON under that id.
    const id = randomUUID();
    const encryptedProviderSecrets = clientSecret === undefined
      ? null
      : seal(id, JSON.stringify({ clientSecret }), encodedKey);
    return {
      row: {
        id,
        ...{
          atlassian: {
            key: "atlassian",
            name: "Atlassian",
            // Any site the person can reach; the email domains limit who connects.
            providerConfig: {
              clientId,
              grantType: "resource",
              products: ["confluence", "jira"],
              redirectUri,
              allowedEmailDomains,
              allowedScopes: ATLASSIAN_SCOPES,
              defaultScopes: ATLASSIAN_DEFAULT_SCOPES,
            },
          },
          "atlassian-mcp": {
            key: "atlassian-mcp",
            name: "Atlassian",
            providerConfig: { allowedScopes: ATLASSIAN_MCP_SCOPES, defaultScopes: ATLASSIAN_MCP_DEFAULT_SCOPES },
          },
          google: {
            key: "google-workspace",
            name: "Google Workspace",
            providerConfig: {
              clientId,
              redirectUri,
              allowedEmailDomains,
              allowedScopes: GOOGLE_SCOPES,
              defaultScopes: GOOGLE_DEFAULT_SCOPES,
            },
          },
          microsoft: { key: "microsoft", name: "Microsoft 365", providerConfig: { tenantId, clientId, allowedScopes: MICROSOFT_SCOPES } },
        }[type],
        providerType: type,
        enabled: true,
        envelopeProvider: "LOCAL_ENV",
        encryptedProviderSecrets,
        createdBy: actor,
        updatedBy: actor,
      },
      operations: encryptedProviderSecrets ? ["connector.saved", "secret.provisioned"] : ["connector.saved"],
    };
  });
}

/**
 * Trial connectors with the same row, audit and sealing format as Weldall's admin UI writes, so a
 * tester needs no own OAuth app. No required scopes: every signed-in person of the company may
 * connect. Inserts each connector whose key is free; an existing one, the admin's or ours, stays.
 */
export async function seedConnectors(db, connectors, encodedKey) {
  const rows = connectorRows(connectors, encodedKey);
  const requestId = `${actor}:${randomUUID()}`;
  for (const { row, operations } of rows) {
    if (await db.connector.findUnique({ where: { key: row.key } })) continue;
    await db.connector.create({ data: row });
    // The audit record Weldall writes for a connector configuration change.
    for (const operation of operations)
      await db.auditEvent.create({
        data: {
          schemaVersion: 1,
          eventType: "connector.configuration",
          actorType: "machine",
          actorId: actor,
          requestId,
          outcome: "success",
          subjectType: "connector",
          subjectId: row.id,
          metadata: { operation },
        },
      });
  }
}

const skillsDir = new URL("./skills/", import.meta.url);

/** The connector skills in bootstrap/skills, in Weldall's IaC skill format. */
export function trialSkills(dir = skillsDir) {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".yml"))
    .sort()
    .flatMap((file) => Object.values(parseYaml(readFileSync(new URL(file, dir), "utf8")).skills));
}

/**
 * Skills with the same row and audit record as Weldall's admin path writes. Inserts each skill
 * whose slug is free; a skill that depends on an MCP connector only while that connector exists.
 */
export async function seedSkills(db, skills) {
  const requestId = `${actor}:${randomUUID()}`;
  for (const skill of skills) {
    if (await db.skill.findUnique({ where: { slug: skill.slug } })) continue;
    const mcpDependencies = (skill.mcpDependencies ?? []).map((dependency) => ({
      ...dependency,
      tools: [...new Set(dependency.tools)].sort(),
    }));
    const keys = mcpDependencies.flatMap((dependency) => dependency.connectorKey ?? []);
    if ((await db.connector.count({ where: { key: { in: keys } } })) < keys.length) continue;
    const created = await db.skill.create({
      data: {
        slug: skill.slug,
        title: skill.title,
        content: skill.content,
        requiredScopes: skill.requiredScopes ?? [],
        mcpDependencies,
        visibility: skill.visibility ?? "DEFAULT",
        ...(skill.meta ? { meta: skill.meta } : {}),
        createdBy: actor,
        updatedBy: actor,
      },
    });
    await db.auditEvent.create({
      data: {
        schemaVersion: 1,
        eventType: "skill.created",
        actorType: "machine",
        actorId: actor,
        requestId,
        outcome: "success",
        subjectType: "skill",
        subjectId: created.id,
        // Weldall's skill snapshot: the content as hash, scopes sorted.
        metadata: {
          slug: created.slug,
          title: created.title,
          requiredScopes: [...created.requiredScopes].sort(),
          visibility: created.visibility,
          meta: created.meta,
          lastUpdatedAt: created.lastUpdatedAt,
          contentSha256: createHash("sha256").update(created.content).digest("hex"),
          mcpDependencies,
          version: created.version,
        },
      },
    });
  }
}
