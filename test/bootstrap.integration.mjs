import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { fetchArtifactsSkills, seedDemo, seedSkills, seedTrial, trialSkills, DEMO_SCOPES } from "../bootstrap/seed.mjs";

const db = new PrismaClient();
const env = {
  WELDALL_ISSUER: "https://weldall.example.com",
  CONTRACTS_ORIGIN: "https://contracts.weldall.example.com",
  CRM_ORIGIN: "https://crm.weldall.example.com",
  TICKETS_ORIGIN: "https://tickets.weldall.example.com",
  WIKI_ORIGIN: "https://wiki.weldall.example.com",
  MAIL_ORIGIN: "https://mail.weldall.example.com",
  PRAXIS_ORIGIN: "https://praxis.weldall.example.com",
  LLM_ORIGIN: "https://llm.weldall.example.com",
  DEMO_GROUP_PROVIDER_TOKEN: randomBytes(32).toString("hex"),
  WELDALL_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
try {
  // This is an ephemeral schema-only database. Production creates system scopes itself.
  const login = await db.scope.create({
    data: {
      key: "weldall:login",
      description: "Login",
      isSystem: true,
      createdBy: "upstream",
      updatedBy: "upstream",
    },
  });
  const admin = await db.scope.create({
    data: {
      key: "weldall:administer",
      description: "Admin",
      isSystem: true,
      createdBy: "upstream",
      updatedBy: "upstream",
    },
  });
  const owner = await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: "owner@example.com",
      createdBy: "upstream",
      updatedBy: "upstream",
      grants: {
        create: [
          { scopeId: login.id, createdBy: "upstream" },
          { scopeId: admin.id, createdBy: "upstream" },
        ],
      },
    },
  });
  await seedDemo({
    $transaction: (work) => db.$transaction(async (tx) => {
      await work(tx);
      const locks = await tx.$queryRaw`SELECT objid FROM pg_locks
        WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted
          AND classid = 0 AND objid IN (49350618, 49350617)`;
      assert.equal(locks.length, 2, "seed must hold upstream configuration locks");
    }),
  }, env);
  const readers = { where: { groupId: "demo-readers" } };
  const firstAssignment = await db.groupScopeAssignment.findFirstOrThrow(readers);
  const catalogs = await db.discoveredSkillCatalog.findMany();
  assert.equal(catalogs.length, 6, "first deploy schedules every skill catalog");
  assert.ok(catalogs.every(x => x.nextRefreshAt.getTime() <= Date.now()));
  const first = await db.downstreamResource.findMany({
    orderBy: { key: "asc" },
  });
  await seedDemo(db, env);
  const second = await db.downstreamResource.findMany({
    orderBy: { key: "asc" },
  });
  assert.deepEqual(
    second.map((x) => x.id),
    first.map((x) => x.id),
  );
  assert.deepEqual(second.map(x => x.version), first.map(x => x.version));
  assert.equal((await db.groupScopeAssignment.findFirstOrThrow(readers)).version, firstAssignment.version);
  assert.equal(await db.discoveredSkillCatalog.count(), 6);
  assert.equal(second.length, 7);
  assert.equal(await db.scope.count(), 9);
  assert.equal(await db.groupProvider.count(), 1);
  assert.equal((await db.groupProvider.findFirstOrThrow()).baseUrl, env.MAIL_ORIGIN, "the mail service hosts the directory");
  assert.equal(await db.groupScopeAssignment.count(), 2);
  assert.equal(await db.resourceRequestPrefix.count(), 7);
  assert.equal(await db.resourceScope.count(), 7);
  const grantsOf = async (groupId) => (await db.groupScopeGrant.findMany({
    where: { assignment: { groupId } },
    include: { scope: true },
  })).map((x) => x.scope.key).sort();
  assert.deepEqual(await grantsOf("demo-readers"), [...DEMO_SCOPES].sort());
  assert.equal(DEMO_SCOPES.includes("praxis:read"), false, "the public group never reads the practice");
  assert.deepEqual(await grantsOf("praxis-demo"), ["praxis:read"]);
  const llm = await db.downstreamResource.findUniqueOrThrow({ where: { key: "llm" } });
  assert.equal(llm.resourceIdentifier, `${env.LLM_ORIGIN}/launcher/v1/weldall`);
  assert.equal(llm.downstreamClientId, "weldall-cli-at-llm");
  assert.equal(llm.skillDiscoveryEnabled, false);
  assert.equal(await db.resourceRequestPrefix.count({ where: { resourceId: llm.id, urlPrefix: llm.resourceIdentifier } }), 1);
  assert.equal(
    await db.emailScopeGrant.count({ where: { assignmentId: owner.id } }),
    2,
  );
  assert.equal(await db.emailScopeAssignment.count(), 1);
  const assignment = await db.groupScopeAssignment.findFirstOrThrow(readers);
  await db.groupScopeGrant.create({
    data: {
      assignmentId: assignment.id,
      scopeId: admin.id,
      createdBy: "test-drift",
    },
  });
  await seedDemo(db, env);
  assert.equal(
    await db.groupScopeGrant.count({ where: { scopeId: admin.id } }),
    0,
  );
  const reconciled = await db.groupScopeAssignment.findFirstOrThrow(readers);
  assert.equal(reconciled.version, assignment.version + 1);
  const staleWrite = await db.groupScopeAssignment.updateMany({
    where: { id: assignment.id, version: assignment.version },
    data: { version: { increment: 1 } },
  });
  assert.equal(staleWrite.count, 0, "stale admin versions cannot overwrite reconciliation");
  await seedDemo(db, env);
  assert.equal((await db.groupScopeAssignment.findFirstOrThrow(readers)).version, reconciled.version);

  await assert.rejects(seedDemo(db, { ...env, CONTRACTS_ORIGIN: "https://moved.example.com" }), /Resource identity changed/);
  assert.equal((await db.downstreamResource.findUniqueOrThrow({ where: { key: "contracts" } })).resourceIdentifier, `${env.CONTRACTS_ORIGIN}/api`);

  const foreign = await db.downstreamResource.create({ data: {
    key: "foreign", name: "Unrelated resource", resourceIdentifier: "https://foreign.example.com/api",
    authorizationServer: "https://foreign.example.com", downstreamClientId: "foreign",
    createdBy: "unrelated-owner", updatedBy: "unrelated-owner",
  } });
  for (const path of ["/", "/api", "/api/", "/api/nested"]) {
    // Exact /api is already owned by the demo; move it temporarily to test the conflict.
    if (path === "/api") await db.resourceRequestPrefix.delete({ where: { urlPrefix: `${env.CONTRACTS_ORIGIN}/api` } });
    const prefix = await db.resourceRequestPrefix.create({ data: {
      resourceId: foreign.id, urlPrefix: `${env.CONTRACTS_ORIGIN}${path}`, createdBy: "unrelated-owner",
    } });
    await assert.rejects(seedDemo(db, env), /overlaps another resource/);
    assert.equal((await db.resourceRequestPrefix.findUniqueOrThrow({ where: { id: prefix.id } })).resourceId, foreign.id);
    await db.resourceRequestPrefix.delete({ where: { id: prefix.id } });
    await seedDemo(db, env);
  }
  await db.resourceRequestPrefix.create({ data: {
    resourceId: foreign.id, urlPrefix: `${env.CONTRACTS_ORIGIN}/api2`, createdBy: "unrelated-owner",
  } });
  await seedDemo(db, env); // Non-overlapping path segments remain valid.
  await db.downstreamResource.delete({ where: { id: foreign.id } });
  await db.downstreamResource.update({
    where: { key: "crm" },
    data: { createdBy: "unrelated-owner" },
  });
  await assert.rejects(seedDemo(db, env), /non-demo object/);
  assert.equal(
    await db.emailScopeGrant.count({ where: { assignmentId: owner.id } }),
    2,
  );
  // Trials: the relay on every run; once, its directory with the group `company` and the client policy.
  await db.downstreamResource.update({ where: { key: "crm" }, data: { createdBy: "weldall-demo-bootstrap" } });
  const trialEnv = {
    WELDALL_ISSUER: env.WELDALL_ISSUER,
    LLM_ORIGIN: env.LLM_ORIGIN,
    ARTIFACTS_ORIGIN: "https://artifacts.weldall.example.com",
    DEMO_GROUP_PROVIDER_TOKEN: randomBytes(32).toString("hex"),
    WELDALL_CREDENTIAL_ENCRYPTION_KEY: env.WELDALL_CREDENTIAL_ENCRYPTION_KEY,
  };
  // Weldall creates the settings row on its first start; the seed never creates it.
  await assert.rejects(seedTrial(db, trialEnv));
  assert.equal(await db.cliSettings.count(), 0);
  await db.cliSettings.create({ data: { id: "default", logoUrl: "", createdBy: "upstream", updatedBy: "upstream" } });
  await seedDemo(db, env);
  assert.equal((await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } })).policy, null, "the demo never writes a policy");
  await seedTrial(db, trialEnv);
  const seeded = await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
  assert.equal(seeded.policy.models.provider, "weldall");
  assert.equal(seeded.policy.modelKey.url, `${env.LLM_ORIGIN}/launcher/v1/weldall/key`);
  assert.equal(seeded.version, 2);
  const directory = await db.groupProvider.findUniqueOrThrow({ where: { key: "company" } });
  assert.equal(directory.baseUrl, env.LLM_ORIGIN, "the relay serves the directory");
  assert.equal(directory.enabled, true);
  assert.deepEqual(await grantsOf("company"), ["artifacts:read", "artifacts:write", "llm-proxy:key", "weldall:login"]);
  const artifacts = () => db.downstreamResource.findUniqueOrThrow({
    where: { key: "artifacts" },
    include: { scopes: { include: { scope: true } }, requestPrefixes: true, discoveredCatalog: true },
  });
  const registered = await artifacts();
  assert.deepEqual(registered.scopes.map((x) => x.scope.key).sort(), ["artifacts:link", "artifacts:publish", "artifacts:read", "artifacts:write"]);
  assert.deepEqual(registered.requestPrefixes.map((x) => x.urlPrefix).sort(), ["https://artifacts.weldall.example.com/api/agent", "https://artifacts.weldall.example.com/api/mcp"]);
  // The skills count as fetched only once Weldall stored them; a failed fetch is due again at once.
  await db.discoveredSkillCatalog.updateMany({ where: { resourceId: registered.id }, data: { nextRefreshAt: new Date("2999-01-01") } });
  const quick = { url: "http://127.0.0.1:1", tries: 1, waitMs: 1 };
  assert.equal(await fetchArtifactsSkills(db, quick), false);
  assert.equal((await artifacts()).discoveredCatalog.nextRefreshAt.getTime(), 0);
  await db.discoveredSkillCatalog.updateMany({ where: { resourceId: registered.id }, data: { lastSuccessfulRefreshAt: new Date() } });
  assert.equal(await fetchArtifactsSkills(db, quick), true);
  assert.equal(await db.emailScopeGrant.count({ where: { assignmentId: owner.id } }), 2, "no email grants touched");
  // Connector skills come with the defaults; the Atlassian one only while its connector exists.
  const skillSlugs = async () => (await db.skill.findMany({ where: { createdBy: "weldall-demo-bootstrap" }, orderBy: { slug: "asc" } })).map((x) => x.slug);
  assert.deepEqual(await skillSlugs(), ["google-workspace", "microsoft-365.read", "microsoft-365.write"]);
  const skillAudits = await db.auditEvent.findMany({ where: { eventType: "skill.created", actorId: "weldall-demo-bootstrap" } });
  assert.equal(skillAudits.length, 3);
  assert.match(skillAudits[0].metadata.contentSha256, /^[0-9a-f]{64}$/);
  // A skill the admin deletes stays deleted on the next run.
  await db.skill.delete({ where: { slug: "google-workspace" } });
  // The admin turns the directory off and sets another policy: a redeploy keeps both.
  await db.groupProvider.update({ where: { id: directory.id }, data: { enabled: false } });
  const adminPolicy = { version: 1, shell: false };
  await db.cliSettings.update({ where: { id: "default" }, data: { policy: adminPolicy } });
  await seedTrial(db, trialEnv);
  assert.equal((await artifacts()).version, registered.version, "a redeploy changes nothing");
  assert.deepEqual((await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } })).policy, adminPolicy);
  assert.deepEqual(await skillSlugs(), ["microsoft-365.read", "microsoft-365.write"]);
  assert.equal((await db.groupProvider.findUniqueOrThrow({ where: { id: directory.id } })).enabled, false);
  await assert.rejects(seedTrial(db, { ...trialEnv, LLM_ORIGIN: env.WELDALL_ISSUER }), /distinct public origins/);

  // Trial connectors: inserted once per key, like the admin UI writes them; an invalid list writes nothing.
  assert.equal(await db.connector.count(), 0, "no TRIAL_CONNECTORS, no connector");
  const clientSecret = randomBytes(24).toString("base64url");
  const connectorsEnv = {
    ...trialEnv,
    WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS: "acme.example",
    TRIAL_CONNECTORS: JSON.stringify([
      { type: "atlassian-mcp" },
      {
        type: "google",
        clientId: "123456789012-abc.apps.googleusercontent.com",
        clientSecret,
        redirectUri: "https://try.example/oauth/google/callback",
      },
      {
        type: "microsoft",
        tenantId: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        clientId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        clientSecret,
      },
    ]),
  };
  const auditsBefore = await db.auditEvent.count();
  await assert.rejects(seedTrial(db, { ...connectorsEnv, TRIAL_CONNECTORS: "[{\"type\":\"microsoft\"}]" }), /^Error: TRIAL_CONNECTORS /);
  assert.equal(await db.connector.count(), 0);
  await seedTrial(db, connectorsEnv);
  const connectors = await db.connector.findMany({ orderBy: { key: "asc" }, include: { requiredScopes: true } });
  assert.deepEqual(connectors.map((x) => [x.key, x.name, x.providerType, x.enabled, x.envelopeProvider, x.version]), [
    ["atlassian-mcp", "Atlassian", "atlassian-mcp", true, "LOCAL_ENV", 1],
    ["google-workspace", "Google Workspace", "google", true, "LOCAL_ENV", 1],
    ["microsoft", "Microsoft 365", "microsoft", true, "LOCAL_ENV", 1],
  ]);
  assert.ok(connectors.every((x) => x.requiredScopes.length === 0), "every signed-in person may connect");
  assert.equal(connectors[0].encryptedProviderSecrets, null, "Atlassian MCP registers its client itself");
  const audits = await db.auditEvent.findMany({ where: { eventType: "connector.configuration" }, orderBy: { id: "asc" } });
  assert.equal(await db.auditEvent.count(), auditsBefore + 5);
  assert.deepEqual(connectors[1].providerConfig.allowedEmailDomains, ["acme.example"]);
  assert.deepEqual(
    audits.map((x) => [x.subjectType, x.subjectId, x.metadata.operation, x.outcome, x.actorType]).sort(),
    [
      ["connector", connectors[0].id, "connector.saved", "success", "machine"],
      ["connector", connectors[1].id, "connector.saved", "success", "machine"],
      ["connector", connectors[1].id, "secret.provisioned", "success", "machine"],
      ["connector", connectors[2].id, "connector.saved", "success", "machine"],
      ["connector", connectors[2].id, "secret.provisioned", "success", "machine"],
    ].sort(),
  );
  // A redeploy, even with another secret, changes nothing; an admin's connector with the key stays.
  await db.connector.update({ where: { key: "atlassian-mcp" }, data: { enabled: false } });
  await seedTrial(db, {
    ...connectorsEnv,
    TRIAL_CONNECTORS: connectorsEnv.TRIAL_CONNECTORS.replaceAll(clientSecret, randomBytes(24).toString("base64url")),
  });
  const again = await db.connector.findMany({ orderBy: { key: "asc" }, include: { requiredScopes: true } });
  assert.deepEqual(again.map(({ updatedAt, enabled, ...x }) => x), connectors.map(({ updatedAt, enabled, ...x }) => x));
  assert.equal(again[0].enabled, false);
  assert.equal(await db.auditEvent.count(), auditsBefore + 5);
  // With the Atlassian MCP connector present, its skill is seeded with sorted, unique tools.
  await seedSkills(db, trialSkills().filter((x) => x.slug === "atlassian.mcp"));
  const atlassian = await db.skill.findUniqueOrThrow({ where: { slug: "atlassian.mcp" } });
  assert.equal(atlassian.visibility, "HIDDEN_IF_UNALLOWED");
  assert.equal(atlassian.mcpDependencies[0].connectorKey, "atlassian-mcp");
  assert.deepEqual(atlassian.mcpDependencies[0].tools, [...atlassian.mcpDependencies[0].tools].sort());
  console.log(
    "PASS bootstrap: catalog scheduling, configuration locks, idempotency, versioned grants, immutable audience, prefix isolation, admin untouched, trial defaults once, trial connectors once, trial skills once.",
  );
} finally {
  await db.$disconnect();
}
