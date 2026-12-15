import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ATLASSIAN_MCP_DEFAULT_SCOPES,
  ATLASSIAN_MCP_SCOPES,
  MICROSOFT_SCOPES,
  connectorRows,
  parseTrialConnectors,
  seal,
} from "../bootstrap/seed.mjs";

const tenantId = "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const clientSecret = "trial~SECRET~value~that~must~never~appear";
const encodedKey = randomBytes(32).toString("base64");

// Copy of unseal in Weldall's apps/weldall/src/server/auth/oidc-credentials.ts, with the key passed in.
function unseal(purpose, id, value, key) {
  const [version, iv, encrypted, tag, extra] = value.split(".");
  if (version !== "v1" || !iv || !encrypted || !tag || extra) throw new Error("format");
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  cipher.setAAD(Buffer.from(`weldall-login:v1:${purpose}:${id}`));
  cipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([cipher.update(Buffer.from(encrypted, "base64url")), cipher.final()]).toString("utf8");
}

test("TRIAL_CONNECTORS: both entries parse, GUIDs normalized like Weldall's config schema", () => {
  assert.deepEqual(parseTrialConnectors(undefined), []);
  assert.deepEqual(parseTrialConnectors("[]"), []);
  assert.deepEqual(
    parseTrialConnectors(
      JSON.stringify([
        { type: "atlassian-mcp" },
        { type: "microsoft", tenantId: ` ${tenantId.toUpperCase()} `, clientId, clientSecret: ` ${clientSecret} ` },
      ]),
    ),
    [{ type: "atlassian-mcp" }, { type: "microsoft", tenantId, clientId, clientSecret }],
  );
});

test("TRIAL_CONNECTORS: every invalid value throws a plain Error naming the variable, never the secret", () => {
  const ms = { type: "microsoft", tenantId, clientId, clientSecret };
  const invalid = {
    "invalid JSON": `[{"type":"microsoft","clientSecret":"${clientSecret}"`,
    "not an array": JSON.stringify(ms),
    "entry not an object": JSON.stringify([clientSecret]),
    "null entry": "[null]",
    "unknown type": JSON.stringify([{ type: "google", clientSecret }]),
    "type with secret": JSON.stringify([{ type: clientSecret }]),
    "duplicate type": JSON.stringify([ms, ms]),
    "duplicate atlassian": JSON.stringify([{ type: "atlassian-mcp" }, { type: "atlassian-mcp" }]),
    "extra field on microsoft": JSON.stringify([{ ...ms, allowedScopes: ["Mail.Send"] }]),
    "extra field on atlassian": JSON.stringify([{ type: "atlassian-mcp", clientSecret }]),
    "missing secret": JSON.stringify([{ ...ms, clientSecret: undefined }]),
    "empty secret": JSON.stringify([{ ...ms, clientSecret: "  " }]),
    "secret not a string": JSON.stringify([{ ...ms, clientSecret: 42 }]),
    "secret too long": JSON.stringify([{ ...ms, clientSecret: "x".repeat(10_001) }]),
    "tenant alias": JSON.stringify([{ ...ms, tenantId: "organizations" }]),
    "tenant holds the secret": JSON.stringify([{ ...ms, tenantId: clientSecret }]),
    "client not a GUID": JSON.stringify([{ ...ms, clientId: `${clientId}0` }]),
    "client not a string": JSON.stringify([{ ...ms, clientId: 1 }]),
  };
  for (const [name, value] of Object.entries(invalid)) {
    let error;
    try {
      parseTrialConnectors(value);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, `${name} must throw`);
    assert.equal(error.constructor, Error, name);
    assert.match(error.message, /^TRIAL_CONNECTORS /, name);
    assert.equal(error.message.includes("trial~SECRET"), false, `${name} echoes the secret`);
    assert.equal(error.message.includes("x".repeat(20)), false, `${name} echoes the value`);
  }
});

test("seal matches Weldall's fixed encryption and binds the connector id", () => {
  const key = Buffer.from(encodedKey, "base64");
  const sealed = seal("connector-provider-secrets", "connector-1", "hello", encodedKey);
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
  assert.equal(unseal("connector-provider-secrets", "connector-1", sealed, key), "hello");
  assert.throws(() => unseal("connector-provider-secrets", "connector-2", sealed, key));
  assert.throws(() => unseal("provider", "connector-1", sealed, key));
  assert.notEqual(seal("connector-provider-secrets", "connector-1", "hello", encodedKey), sealed, "fresh IV");
  // Weldall's key() accepts only canonical base64 of 32 bytes.
  assert.throws(() => seal("connector-provider-secrets", "c", "v", randomBytes(16).toString("base64")));
  assert.throws(() => seal("connector-provider-secrets", "c", "v", encodedKey.replace(/=$/, "")));
});

test("connector rows: what Weldall's saveConnectorConfiguration writes for the same input", () => {
  const rows = connectorRows(
    [{ type: "atlassian-mcp" }, { type: "microsoft", tenantId, clientId, clientSecret }],
    encodedKey,
  );
  const [atlassian, microsoft] = rows;
  assert.deepEqual(atlassian.operations, ["connector.saved"]);
  assert.deepEqual(microsoft.operations, ["connector.saved", "secret.provisioned"]);
  const { id: atlassianId, ...atlassianRow } = atlassian.row;
  assert.match(atlassianId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(atlassianRow, {
    key: "atlassian-mcp",
    name: "Atlassian",
    providerType: "atlassian-mcp",
    enabled: true,
    envelopeProvider: "LOCAL_ENV",
    providerConfig: { allowedScopes: ATLASSIAN_MCP_SCOPES, defaultScopes: ATLASSIAN_MCP_DEFAULT_SCOPES },
    encryptedProviderSecrets: null,
    createdBy: "weldall-demo-bootstrap",
    updatedBy: "weldall-demo-bootstrap",
  });
  const { id, encryptedProviderSecrets, ...microsoftRow } = microsoft.row;
  assert.deepEqual(microsoftRow, {
    key: "microsoft",
    name: "Microsoft 365",
    providerType: "microsoft",
    enabled: true,
    envelopeProvider: "LOCAL_ENV",
    providerConfig: { tenantId, clientId, allowedScopes: MICROSOFT_SCOPES },
    createdBy: "weldall-demo-bootstrap",
    updatedBy: "weldall-demo-bootstrap",
  });
  // encryptProviderSecrets seals JSON.stringify(parseSecrets(input)) under the connector id.
  const key = Buffer.from(encodedKey, "base64");
  assert.equal(
    unseal("connector-provider-secrets", id, encryptedProviderSecrets, key),
    JSON.stringify({ clientSecret }),
  );
  assert.throws(() => unseal("connector-provider-secrets", atlassianId, encryptedProviderSecrets, key));
  assert.equal(JSON.stringify(rows).includes(clientSecret), false, "the secret is only stored sealed");
});

test("connector scopes: canonical, Weldall 0.16.0's offered lists", () => {
  const sorted = (list) => [...new Set(list)].sort();
  for (const list of [MICROSOFT_SCOPES, ATLASSIAN_MCP_SCOPES, ATLASSIAN_MCP_DEFAULT_SCOPES])
    assert.deepEqual(list, sorted(list));
  // providers/microsoft/setup.ts: every optional delegated permission of 0.16.0 except
  // Sites.Selected, which Weldall refuses next to the *.All permissions that reach every site.
  assert.deepEqual(MICROSOFT_SCOPES, [
    "Calendars.Read", "Calendars.ReadWrite", "Channel.ReadBasic.All", "ChannelMessage.Read.All",
    "Chat.Read", "Files.Read", "Files.Read.All", "Files.ReadWrite", "Files.ReadWrite.All",
    "Mail.Read", "Mail.ReadWrite", "Mail.Send", "OnlineMeetingTranscript.Read.All",
    "OnlineMeetings.Read", "Sites.Read.All", "Tasks.Read", "Team.ReadBasic.All",
  ]);
  // @weldall/sdk/mcp ATLASSIAN_MCP_SCOPES; defaults only read and search.
  assert.equal(ATLASSIAN_MCP_SCOPES.length, 8);
  assert.ok(ATLASSIAN_MCP_DEFAULT_SCOPES.every((scope) => ATLASSIAN_MCP_SCOPES.includes(scope)));
  assert.ok(ATLASSIAN_MCP_DEFAULT_SCOPES.every((scope) => /^(read|search):/.test(scope)));
});

test("trial compose: connectors and the client download link reach their services", async () => {
  const trial = await readFile(new URL("../trial/compose.yaml", import.meta.url), "utf8");
  const service = (name) => trial.split(new RegExp(`^  ${name}:$`, "m"))[1].split(/^  [a-z]+:$/m)[0];
  assert.ok(service("bootstrap").includes("TRIAL_CONNECTORS: ${TRIAL_CONNECTORS:-[]}"));
  assert.ok(service("weldall").includes("WELDALL_CLIENT_DOWNLOAD_URL: ${WELDALL_CLIENT_DOWNLOAD_URL:-}"));
  assert.match(trial, /seibertgroup\/weldall:0\.16\.0@/, "the image moves with the release that has /start");
});
