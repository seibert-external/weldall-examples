import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  ATLASSIAN_MCP_DEFAULT_SCOPES,
  ATLASSIAN_MCP_SCOPES,
  GOOGLE_DEFAULT_SCOPES,
  GOOGLE_SCOPES,
  MICROSOFT_SCOPES,
  connectorRows,
  parseTrialConnectors,
  seal,
} from "../bootstrap/seed.mjs";

const tenantId = "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const clientSecret = "trial~SECRET~value~that~must~never~appear";
const encodedKey = randomBytes(32).toString("base64");
const googleClientId = "123456789012-abc.apps.googleusercontent.com";
const redirectUri = "https://try.example/oauth/google/callback";
const domains = "acme.example, Sub.Acme.example acme.example";
const allowedEmailDomains = ["acme.example", "sub.acme.example"];

// Weldall's unseal for its sealing format, with the key passed in.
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

test("TRIAL_CONNECTORS: google takes the company domains as Weldall parses them", () => {
  assert.deepEqual(
    parseTrialConnectors(
      JSON.stringify([{ type: "google", clientId: ` ${googleClientId} `, clientSecret: ` ${clientSecret} `, redirectUri }]),
      domains,
    ),
    [{ type: "google", clientId: googleClientId, clientSecret, redirectUri, allowedEmailDomains }],
  );
});

test("TRIAL_CONNECTORS: every invalid value throws a plain Error naming the variable, never the secret", () => {
  const ms = { type: "microsoft", tenantId, clientId, clientSecret };
  const gc = { type: "google", clientId: googleClientId, clientSecret, redirectUri };
  const invalid = {
    "invalid JSON": `[{"type":"microsoft","clientSecret":"${clientSecret}"`,
    "not an array": JSON.stringify(ms),
    "entry not an object": JSON.stringify([clientSecret]),
    "unknown type": JSON.stringify([{ type: "slack", clientSecret }]),
    "type with secret": JSON.stringify([{ type: clientSecret }]),
    "duplicate type": JSON.stringify([ms, ms]),
    "extra field on microsoft": JSON.stringify([{ ...ms, allowedScopes: ["Mail.Send"] }]),
    "missing secret": JSON.stringify([{ ...ms, clientSecret: undefined }]),
    "empty secret": JSON.stringify([{ ...ms, clientSecret: "  " }]),
    "secret not a string": JSON.stringify([{ ...ms, clientSecret: 42 }]),
    "secret too long": JSON.stringify([{ ...ms, clientSecret: "x".repeat(10_001) }]),
    "tenant alias": JSON.stringify([{ ...ms, tenantId: "organizations" }]),
    "client not a GUID": JSON.stringify([{ ...ms, clientId: `${clientId}0` }]),
    "google without redirectUri": JSON.stringify([{ ...gc, redirectUri: undefined }]),
    "google with tenantId": JSON.stringify([{ ...gc, tenantId }]),
    "google redirectUri over http": JSON.stringify([{ ...gc, redirectUri: redirectUri.replace("https", "http") }]),
    "google redirectUri not a URL": JSON.stringify([{ ...gc, redirectUri: clientSecret }]),
    "google redirectUri too long": JSON.stringify([{ ...gc, redirectUri: `${redirectUri}?${"x".repeat(2000)}` }]),
    "google empty clientId": JSON.stringify([{ ...gc, clientId: " " }]),
    "google clientId too long": JSON.stringify([{ ...gc, clientId: "x".repeat(501) }]),
    "google empty secret": JSON.stringify([{ ...gc, clientSecret: "" }]),
  };
  for (const [name, value] of Object.entries(invalid))
    assert.throws(
      () => parseTrialConnectors(value, domains),
      (error) =>
        error.constructor === Error && error.message.startsWith("TRIAL_CONNECTORS ") && !error.message.includes("trial~SECRET"),
      name,
    );
  // Without valid company domains the operator's app would admit any Google account.
  for (const value of ["", " , ", "trial~SECRET", Array.from({ length: 51 }, (_, i) => `d${i}.example`).join()])
    assert.throws(
      () => parseTrialConnectors(JSON.stringify([gc]), value),
      (error) => error.message.includes("WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS") && !error.message.includes("trial~SECRET"),
    );
});

test("Google scopes: allowed ones exclude BigQuery and Google Ads, defaults among them, sorted", () => {
  assert.equal(GOOGLE_SCOPES.some((x) => /bigquery|adwords/.test(x)), false);
  assert.equal(GOOGLE_SCOPES.length, 14);
  assert.ok(GOOGLE_DEFAULT_SCOPES.every((x) => GOOGLE_SCOPES.includes(x)));
  assert.deepEqual(GOOGLE_SCOPES, [...GOOGLE_SCOPES].sort());
  assert.deepEqual(GOOGLE_DEFAULT_SCOPES, [...GOOGLE_DEFAULT_SCOPES].sort());
});

test("seal matches Weldall's fixed encryption and binds the connector id", () => {
  const key = Buffer.from(encodedKey, "base64");
  const sealed = seal("connector-1", "hello", encodedKey);
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
  assert.equal(unseal("connector-provider-secrets", "connector-1", sealed, key), "hello");
  assert.throws(() => unseal("connector-provider-secrets", "connector-2", sealed, key));
  assert.throws(() => unseal("provider", "connector-1", sealed, key));
  assert.notEqual(seal("connector-1", "hello", encodedKey), sealed, "fresh IV");
  // Weldall accepts only canonical base64 of 32 bytes as the key.
  assert.throws(() => seal("c", "v", randomBytes(16).toString("base64")));
  assert.throws(() => seal("c", "v", encodedKey.replace(/=$/, "")));
});

test("connector rows: what Weldall's admin UI writes for the same input", () => {
  const rows = connectorRows(
    [
      { type: "atlassian-mcp" },
      { type: "microsoft", tenantId, clientId, clientSecret },
      { type: "google", clientId: googleClientId, clientSecret, redirectUri, allowedEmailDomains },
    ],
    encodedKey,
  );
  const [atlassian, microsoft, google] = rows;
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
  // The secret is sealed as JSON under the connector id.
  const key = Buffer.from(encodedKey, "base64");
  assert.equal(
    unseal("connector-provider-secrets", id, encryptedProviderSecrets, key),
    JSON.stringify({ clientSecret }),
  );
  assert.throws(() => unseal("connector-provider-secrets", atlassianId, encryptedProviderSecrets, key));
  const { id: googleId, encryptedProviderSecrets: googleSecrets, ...googleRow } = google.row;
  assert.deepEqual(google.operations, ["connector.saved", "secret.provisioned"]);
  assert.deepEqual(googleRow, {
    key: "google-workspace",
    name: "Google Workspace",
    providerType: "google",
    enabled: true,
    envelopeProvider: "LOCAL_ENV",
    providerConfig: {
      clientId: googleClientId,
      redirectUri,
      allowedEmailDomains,
      allowedScopes: GOOGLE_SCOPES,
      defaultScopes: GOOGLE_DEFAULT_SCOPES,
    },
    createdBy: "weldall-demo-bootstrap",
    updatedBy: "weldall-demo-bootstrap",
  });
  assert.equal(unseal("connector-provider-secrets", googleId, googleSecrets, key), JSON.stringify({ clientSecret }));
  assert.equal(JSON.stringify(rows).includes(clientSecret), false, "the secret is only stored sealed");
});
