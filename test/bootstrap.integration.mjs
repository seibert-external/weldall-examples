import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { seedDemo, seedTrial, DEMO_SCOPES } from "../bootstrap/seed.mjs";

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
  assert.equal(await db.groupScopeAssignment.count(), 3);
  assert.equal(await db.resourceRequestPrefix.count(), 7);
  assert.equal(await db.resourceScope.count(), 7);
  const grantsOf = async (groupId) => (await db.groupScopeGrant.findMany({
    where: { assignment: { groupId } },
    include: { scope: true },
  })).map((x) => x.scope.key).sort();
  assert.deepEqual(await grantsOf("demo-readers"), [...DEMO_SCOPES].sort());
  assert.equal(DEMO_SCOPES.includes("praxis:read"), false, "the public group never reads the practice");
  assert.deepEqual(await grantsOf("praxis-demo"), ["praxis:read"]);
  assert.deepEqual(await grantsOf("model-demo"), ["llm-proxy:key"]);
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
  // Trials: the relay on every run; once, the installed admin's model access and the client policy.
  await db.downstreamResource.update({ where: { key: "crm" }, data: { createdBy: "weldall-demo-bootstrap" } });
  const trialEnv = { WELDALL_ISSUER: env.WELDALL_ISSUER, LLM_ORIGIN: env.LLM_ORIGIN };
  // Weldall creates the settings row on its first start; the seed never creates it.
  await assert.rejects(seedTrial(db, trialEnv));
  assert.equal(await db.cliSettings.count(), 0);
  await db.cliSettings.create({ data: { id: "default", logoUrl: "", createdBy: "upstream", updatedBy: "upstream" } });
  await assert.rejects(seedTrial(db, trialEnv), /not installed/);
  const ownerUser = await db.user.create({ data: { id: "owner", name: "owner", email: "owner@example.com", emailVerified: true } });
  await db.loginInstallation.create({ data: { id: "default", state: "COMPLETED", completedAdminUserId: ownerUser.id, completedAt: new Date() } });
  const ownerVersion = (await db.emailScopeAssignment.findUniqueOrThrow({ where: { id: owner.id } })).version;
  await seedDemo(db, env);
  assert.equal((await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } })).policy, null, "the demo never writes a policy");
  const ownerScopes = async () => (await db.emailScopeGrant.findMany({ where: { assignmentId: owner.id }, include: { scope: true } }))
    .map((x) => x.scope.key).sort();
  await seedTrial(db, trialEnv);
  const seeded = await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
  assert.equal(seeded.policy.models.provider, "weldall");
  assert.equal(seeded.policy.modelKey.url, `${env.LLM_ORIGIN}/launcher/v1/weldall/key`);
  assert.equal(seeded.version, 2);
  assert.deepEqual(await ownerScopes(), ["llm-proxy:key", "weldall:administer", "weldall:login"]);
  assert.equal((await db.emailScopeAssignment.findUniqueOrThrow({ where: { id: owner.id } })).version, ownerVersion + 1);
  // The admin takes back the own model access and sets another policy: both stay.
  await db.emailScopeGrant.deleteMany({ where: { assignmentId: owner.id, scope: { key: "llm-proxy:key" } } });
  const adminPolicy = { version: 1, shell: false };
  await db.cliSettings.update({ where: { id: "default" }, data: { policy: adminPolicy } });
  await seedTrial(db, trialEnv);
  assert.deepEqual((await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } })).policy, adminPolicy);
  assert.deepEqual(await ownerScopes(), ["weldall:administer", "weldall:login"]);
  await assert.rejects(seedTrial(db, { ...trialEnv, LLM_ORIGIN: env.WELDALL_ISSUER }), /distinct public origins/);
  console.log(
    "PASS bootstrap: catalog scheduling, configuration locks, idempotency, versioned grants, immutable audience, prefix isolation, admin untouched, trial defaults once.",
  );
} finally {
  await db.$disconnect();
}
