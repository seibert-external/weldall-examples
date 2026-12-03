import { createCipheriv, randomBytes } from "node:crypto";

// The public group reads every company demo system, not the dental practice;
// never administration or IaC.
export const DEMO_SCOPES = ["weldall:login", "contracts:read", "crm:read", "tickets:read", "wiki:read", "mail:read"];
export const DEMO_SERVICES = [
  { key: "contracts", name: "Vertragsregister", env: "CONTRACTS_ORIGIN" },
  { key: "crm", name: "CRM", env: "CRM_ORIGIN" },
  { key: "tickets", name: "Ticketsystem", env: "TICKETS_ORIGIN" },
  { key: "wiki", name: "Wiki", env: "WIKI_ORIGIN" },
  // Also serves the Token-authenticated group directory.
  { key: "mail", name: "Postfach", env: "MAIL_ORIGIN", groupProvider: true },
  // Customer demos only: readable by the praxis-demo group, not by demo-readers.
  { key: "praxis", name: "Praxisverwaltung", env: "PRAXIS_ORIGIN" },
  // The mobile app's model relay: only the key route, no skills. Readable by the
  // model-demo group, never by demo-readers.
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
  { id: "model-demo", scopes: ["llm-proxy:key"] },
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
    assertOwned(
      await tx.groupProvider.findUnique({ where: { key: "demo-readers" } }),
      "demo-readers",
    );
    const existingProvider = await tx.groupProvider.findUnique({
      where: { id: providerId },
    });
    assertOwned(existingProvider, providerId);
    if (existingProvider && existingProvider.key !== "demo-readers")
      throw new Error("Demo provider ID conflict");
    await tx.groupProvider.upsert({
      where: { id: providerId },
      create: {
        id: providerId,
        key: "demo-readers",
        name: "Public demo readers",
        adapterType: "management-api-v1",
        baseUrl: providerOrigin,
        enabled: true,
        ...credential,
        createdBy: actor,
        updatedBy: actor,
      },
      update: {
        baseUrl: providerOrigin,
        enabled: true,
        ...credential,
        version: { increment: 1 },
        updatedBy: actor,
      },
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

/** One resource with its single scope and request prefix; returns the scope. */
async function seedResource(tx, service) {
  assertOwned(
    await tx.scope.findUnique({ where: { key: service.scope } }),
    service.scope,
  );
  const scope = await tx.scope.upsert({
    where: { key: service.scope },
    create: {
      key: service.scope,
      description: service.scopeDescription,
      createdBy: actor,
      updatedBy: actor,
    },
    update: {},
  });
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
      current.scopes.length !== 1 ||
      current.scopes[0]?.scopeId !== scope.id ||
      current.requestPrefixes.length !== 1 ||
      current.requestPrefixes[0]?.urlPrefix !== service.resourceIdentifier);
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
    where: { resourceId: resource.id, scopeId: { not: scope.id } },
  });
  await tx.resourceScope.upsert({
    where: {
      resourceId_scopeId: { resourceId: resource.id, scopeId: scope.id },
    },
    create: { resourceId: resource.id, scopeId: scope.id },
    update: {},
  });
  await tx.resourceRequestPrefix.deleteMany({
    where: {
      resourceId: resource.id,
      urlPrefix: { not: service.resourceIdentifier },
    },
  });
  const foreignPrefixes = await tx.resourceRequestPrefix.findMany({
    where: { resourceId: { not: resource.id } },
  });
  // Our prefix overlaps /, itself and every descendant of it.
  // Compare path segments, not string startsWith (which matches /api2).
  const overlaps = foreignPrefixes.some(({ urlPrefix }) => {
    const url = new URL(urlPrefix);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return url.origin === service.origin &&
      (path === "/" || path === service.path || path.startsWith(`${service.path}/`));
  });
  if (overlaps)
    throw new Error("Request prefix overlaps another resource");
  await tx.resourceRequestPrefix.upsert({
    where: { urlPrefix: service.resourceIdentifier },
    create: {
      resourceId: resource.id,
      urlPrefix: service.resourceIdentifier,
      createdBy: actor,
    },
    update: {},
  });
  // refreshDueCatalogs only sweeps existing rows, including on first deploy.
  if (service.skillDiscovery)
    await tx.discoveredSkillCatalog.upsert({
      where: { resourceId: resource.id },
      create: { resourceId: resource.id, nextRefreshAt: new Date(0) },
      update: { nextRefreshAt: new Date(0) },
    });
  return scope;
}

/**
 * Trial instances: no demo company and no group directory. Registers the model relay and,
 * once, the defaults: the client policy and model access for the admin Weldall installed
 * from WELDALL_INSTALL_*. The admin grants colleagues weldall:login and llm-proxy:key in
 * the admin UI; the login provider admits only the company's domains.
 */
export async function seedTrial(db, env) {
  const relay = relayService(env);
  if (origin(env.WELDALL_ISSUER) === relay.origin)
    throw new Error("Weldall and the model relay require distinct public origins");
  return db.$transaction(async (tx) => {
    await lockConfiguration(tx);
    const scope = await seedResource(tx, relay);
    // Defaults are written once, together: Weldall creates the row on its first start with no
    // policy. A policy or grant the admin changed since (admin UI, IaC) stays.
    const settings = await tx.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
    if (settings.policy !== null) return;
    const installation = await tx.loginInstallation.findUnique({
      where: { id: "default" },
      include: { completedAdminUser: true },
    });
    if (installation?.state !== "COMPLETED" || !installation.completedAdminUser)
      throw new Error("Weldall is not installed yet; set WELDALL_INSTALL_*");
    const assignment = await tx.emailScopeAssignment.findUniqueOrThrow({
      where: { normalizedEmail: installation.completedAdminUser.email },
    });
    await tx.emailScopeGrant.upsert({
      where: { assignmentId_scopeId: { assignmentId: assignment.id, scopeId: scope.id } },
      create: { assignmentId: assignment.id, scopeId: scope.id, createdBy: actor },
      update: {},
    });
    await tx.emailScopeAssignment.update({
      where: { id: assignment.id },
      data: { version: { increment: 1 }, updatedBy: actor },
    });
    await tx.cliSettings.update({
      where: { id: "default" },
      data: { policy: trialClientPolicy(env), version: { increment: 1 }, updatedBy: actor },
    });
  });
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
