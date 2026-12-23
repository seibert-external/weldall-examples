# Trial instance

`trial/compose.yaml` runs one Weldall trial for one company: the Weldall server with the company's
own login, the model relay `llm`, Weldall Artifacts, PostgreSQL, Redis, the bootstrap job and the
optional event reporter `reporter`. There is no demo company; the tester connects the company's own systems in
Weldall (for example Atlassian through MCP). The public demo shows the demo company. The trial differs from the demo in `../compose.yaml`:

- Nothing is built on deploy. Weldall comes from `seibertgroup/weldall`, the relay and the bootstrap
  job from the operator's own registry: build the two images from this repository's Dockerfiles (see
  [Local check](#local-check)) and push them to `<DEMO_IMAGE_REPOSITORY>/weldall-examples-<name>:sha-<commit>`.
- No Dex and no Caddy. Login is the trial company's OIDC provider, installed from
  `WELDALL_INSTALL_*` on the first start; it signs in only verified addresses of the domains in
  `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS`. Coolify routes the domains of each service.
- The relay is also Weldall's group directory: every address of those same domains is in the group
  `company`, which grants `weldall:login` and model access `llm-proxy:key`. So everyone of the
  company signs in and uses models without being added. Weldall has no per-person exclusion: to
  stop one person, the admin removes the `company` assignment (or disables the directory) and
  grants the others by email.
- `artifacts` is Weldall Artifacts with a database of its own (`artifacts-db`): people of the company
  build pages, boards and presentations with their agent. They sign in with the same login client
  and share by inviting colleagues by email. Links for everyone are off, so a trial cannot be used
  to publish pages; so are sharing with the whole company, which needs a machine client, and camera
  and microphone in pages.
- The relay forwards to SeibertGPT's OpenAI-compatible API with one SeibertGPT key per instance.
- `bootstrap` registers the relay as the resource `llm` (scope `llm-proxy:key`) and artifacts as
  `artifacts` on every deploy, and has Weldall fetch the artifacts skills.
  Once, together, it registers the directory with the group `company` and writes the default
  client policy: model provider `weldall` with the model `weldall-demo`, key route
  `https://<p>-llm.<d>/launcher/v1/weldall/key` on host `<p>-llm.<d>`. The desktop app sends chats
  to `https://<p>-llm.<d>/v1/chat/completions`. A policy, directory or group the admin changes later
  stays, as long as a policy is set.

Weldall installs from `WELDALL_INSTALL_*` on the first start (0.13.0 and later) and checks the
issuer through OIDC discovery first; an issuer it cannot discover stops the start. The
`seibertgroup/weldall` tag and the source pin in `../compose.yaml` move together.

## Deploy

1. `node trial/generate-env.mjs` prints the 18 per-instance secrets as env lines.
   Write them only into the instance's runtime environment. Generate once per instance; the keys
   and passwords must stay unchanged for the instance's lifetime.
2. Set the variables below. Coolify: build pack *Docker Compose*, compose location
   `/trial/compose.yaml`, every variable runtime-only (there is no build), and *Escape special
   characters in labels* off (API: `is_container_label_escape_enabled: false`), so the labels
   below get `TRIAL_PREFIX` and `TRIAL_DOMAIN`. With escaping on, the instance does not route at
   all. Deploy a fixed commit of this repository, not the branch head.
3. Domains, with `<p>` = `TRIAL_PREFIX` and `<d>` = `TRIAL_DOMAIN`:

   | Service | Port | Domain |
   |---|---|---|
   | `weldall` | 3000 | `https://<p>.<d>` |
   | `llm` | 3006 | `https://<p>-llm.<d>` |
   | `artifacts` | 8790 | `https://<p>-artifacts.<d>` and `https://<p>-pages.<d>` |

   Where TLS ends decides the scheme of the Coolify domains; Coolify always needs the port:

   - **Edge in front of Traefik** (default): Coolify domains `http://<host>:<port>`, the edge
     terminates TLS and forwards plain HTTP to Traefik. `TRIAL_TRAEFIK_TLS=false`,
     `TRIAL_EDGE_HOPS=1`.
   - **Traefik on the internet**: Coolify domains `https://<host>:<port>`, so Coolify's routers
     request the certificates (the server's resolver, `letsencrypt` by default) and redirect
     `http` to `https`. `TRIAL_TRAEFIK_TLS=true`, `TRIAL_EDGE_HOPS=0`.

4. Register `https://<p>.<d>/api/auth/callback/00000000-0000-4000-8000-000000000001` (or a
   wildcard covering it) and `https://<p>-artifacts.<d>/auth/callback` with the OIDC client. The admin signs in at `https://<p>.<d>`.

## Isolation and limits

Instances of different companies share one Coolify worker and its Traefik.

- **Network.** Coolify puts every service on a network of its own per app and connects only its
  proxy to it; the shared `coolify` network is added only with *Connect to predefined network*,
  which stays off. No service publishes a host port (`ports:`).
- **Resources.** Every container has `mem_limit`, `cpus` and `pids_limit`. Idle, an instance uses
  about 550 MiB. Redis keeps at most 128 MB (`noeviction`: keys and replay proofs are never
  dropped); the relay caps keys per person and hour, so a full Redis means abuse, and the relay
  then refuses with 503. Docker cannot cap a volume's size: the PostgreSQL, Redis and artifacts volumes
  share the worker's disk, so the worker needs a disk alarm, and a full instance is deleted.
- **Edge.** `artifacts` sends its own security headers and limits requests itself, and its page host must
  allow framing by the main host, so it uses Coolify's routers. One label router refuses to open an address of the page host as a tab: it works
  without a login for five minutes and would otherwise be a public page on this domain. Traefik labels on `weldall` and `llm` add routers above the ones Coolify generates
  (priority 1000 and more), so every answer goes through them:
  - Security headers: HSTS (one year), `nosniff` and `X-Frame-Options: DENY`, so neighbouring
    instances cannot frame Weldall's pages; the relay also sends `Referrer-Policy: no-referrer`.
    Traefik replaces a header the app sets itself, so Weldall keeps its own CSP (the avatar
    route's sandbox) and referrer policy (`no-referrer` on login and connections); elsewhere the
    browser default `strict-origin-when-cross-origin` applies.
  - `/api/auth/oidc/*` (starting a login, setup, provider admin): 5 requests per second, burst
    50. Weldall keeps at most 10,000 open login attempts per instance for 10 minutes; at this
    rate one source cannot fill them. Token refresh and sessions under `/api/auth/` are not
    limited, so a company behind one address is not slowed down.
  - `/launcher/v1/weldall/key`: 1 request per second, burst 20.
  - The `weldall` routers compress like Coolify's own (`gzip`).
  - The routers listen on both entry points. With `TRIAL_TRAEFIK_TLS=true` they take only TLS
    connections and use the certificate Coolify's router for the same host obtained; plain
    HTTP then reaches Coolify's router, which redirects to `https`.
  - The limits count per client address: with `TRIAL_EDGE_HOPS=1` the last `X-Forwarded-For`
    entry, with `0` the address Traefik received the connection from. Traefik trusts that
    header only from addresses in its `forwardedHeaders.trustedIPs` and drops it otherwise; with
    `1` and the edge not trusted there, all clients of an instance share one budget. That still
    protects the login, but an attack also blocks real logins while it lasts.
- **Model budget.** The relay counts tokens from the upstream's `usage` against
  `LLM_TOKEN_BUDGET` over the instance's lifetime and refuses once it is used up. An answer
  without usage (the client hung up) counts its request size and `max_tokens`. Requests already
  running when the budget runs out still finish, so it can overshoot by those. The same tokens
  also count per person and UTC day against `LLM_TOKEN_LIMIT_ACCOUNT_DAY`, so one person cannot
  use up the budget for everyone in one day.

## Product events

The `reporter` service checks the instance every five minutes, read-only, and sends each of these
events once to PostHog, without person profiles. They carry event names and counts only, never
content, emails or person ids. Sent events are remembered in Redis.

| Event | When |
|---|---|
| `weldall_trial_first_login` | Someone signed in (an `Account` row; the installed admin's `User` row exists before), property `users` |
| `weldall_trial_second_user` | A second person signed in, property `users` |
| `weldall_trial_first_model_call` | The relay counted the first tokens (`llm:tokens`) |
| `weldall_trial_connector_connected` | The first connection, property `connector_type` (the connector's provider type) |
| `weldall_trial_desktop_connected` | The first sign-in with the desktop app or the CLI (`OAuthDeviceRefreshBinding` row; both use the client `weldall-cli`) |

Without `POSTHOG_API_KEY` the reporter idles and sends nothing. With the key but without
`POSTHOG_HOST` or `TRIAL_ID` it fails at the start, naming the variable, and keeps restarting.

## Variables

Build-time: none. All variables are runtime variables.
Coolify hands every variable to every container (its `.env` as `env_file`); `x-no-secrets` in
`compose.yaml` overrides each secret a service does not use with a placeholder. A new secret goes
into that list too.

| Variable | Secret | Source | Meaning |
|---|---|---|---|
| `DEMO_IMAGE_REPOSITORY` | no | provisioning | Registry path that holds `weldall-examples-node` and `-bootstrap`, e.g. `registry.example.com/acme` |
| `DEMO_IMAGE_TAG` | no | provisioning | Image tag `sha-<commit>`: the same commit `trial/compose.yaml` is deployed from, so server and bootstrap schema match |
| `DEMO_NODE_DIGEST`, `DEMO_BOOTSTRAP_DIGEST` | no | provisioning | `sha256:<hex>` digest of the two images under that tag; Docker pulls by digest, the tag only names it |
| `TRIAL_PREFIX` | no | provisioning | Host prefix of the instance, e.g. the company slug |
| `TRIAL_DOMAIN` | no | provisioning | Parent domain of the instance hosts |
| `TRIAL_TRAEFIK_TLS` | no | default `false` | `true` when Traefik terminates TLS itself (Coolify domains `https://`), `false` when an edge in front of it does |
| `TRIAL_EDGE_HOPS` | no | default `1` | Proxies in front of Traefik that append to `X-Forwarded-For`; `0` when Traefik is on the internet |
| `WELDALL_INSTALL_ADMIN_EMAIL` | no | provisioning | First admin, the person who started the trial |
| `WELDALL_INSTALL_OIDC_ISSUER` | no | provisioning | OIDC issuer of the login provider |
| `WELDALL_INSTALL_OIDC_CLIENT_ID` | no | provisioning | OIDC client id |
| `WELDALL_INSTALL_OIDC_CLIENT_SECRET` | yes | provisioning | OIDC client secret |
| `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS` | no | provisioning | Company domain(s), comma-separated: who may sign in, use models and connect the Google and Atlassian connectors |
| `LLM_UPSTREAM_KEY` | yes | provisioning | SeibertGPT key of this instance |
| `LLM_UPSTREAM_URL` | no | default `https://api.seibert.ai/v1` | OpenAI-compatible upstream |
| `LLM_UPSTREAM_MODEL` | no | default `deepseek-v41-flash` | Upstream model alias |
| `LLM_LIMIT_ACCOUNT` | no | default `1000` | Requests per person per UTC day |
| `LLM_LIMIT_DEMO` | no | default `3000` | Requests per instance per UTC day |
| `LLM_TOKEN_BUDGET` | no | default `8000000` | Tokens the instance may use over its lifetime; keep it below the SeibertGPT quota of `LLM_UPSTREAM_KEY` |
| `LLM_TOKEN_LIMIT_ACCOUNT_DAY` | no | default a quarter of `LLM_TOKEN_BUDGET` | Tokens per person per UTC day |
| `POSTHOG_API_KEY` | no | provisioning, optional | PostHog project key for the [product events](#product-events); empty turns them off |
| `POSTHOG_HOST` | no | provisioning, optional | PostHog host, e.g. `https://eu.i.posthog.com`; required with the key |
| `TRIAL_ID` | no | provisioning, optional | The control app's trial id; events go to distinct id `weldall-trial:<TRIAL_ID>`; required with the key |
| `TRIAL_CONNECTORS` | yes | provisioning, default `[]` | Connectors the bootstrap creates, [below](#connectors) |
| `WELDALL_CLIENT_DOWNLOAD_URL` | no | provisioning, optional | HTTPS link to the Weldall app download, shown on `/start` (Weldall releases with `/start`); empty: "Your admin provides the Weldall app." |
| `WELDALL_CLIENT_DOWNLOADS` | no | provisioning, optional | JSON array of `{os, arch?, label?, url}` with `os` one of `mac`, `windows`, `linux` and an HTTPS `url`; `/start` offers the visitor's platform first. Replaces `WELDALL_CLIENT_DOWNLOAD_URL` on `/start` when set (Weldall releases with per-platform downloads). |
| `POSTGRES_PASSWORD` | yes | `generate-env.mjs` | Database password |
| `ARTIFACTS_DB_PASSWORD` | yes | `generate-env.mjs` | Password of the artifacts database |
| `ARTIFACTS_VIEW_TOKEN_SECRET` | yes | `generate-env.mjs` | Signs the short-lived addresses of pages in artifacts |
| `REDIS_PASSWORD` | yes | `generate-env.mjs` | Redis password |
| `BETTER_AUTH_SECRET` | yes | `generate-env.mjs` | Session secret |
| `WELDALL_SETUP_TOKEN` | yes | `generate-env.mjs` | Token for the browser `/setup` fallback |
| `WELDALL_CREDENTIAL_ENCRYPTION_KEY` | yes | `generate-env.mjs` | Encrypts provider secrets |
| `WELDALL_CONNECTOR_KEK` | yes | `generate-env.mjs` | Wraps connector data keys |
| `DEMO_GROUP_PROVIDER_TOKEN` | yes | `generate-env.mjs` | Weldall's token for the group directory on `llm` |
| `<S>_SIGNING_KID`, `<S>_SIGNING_PUBLIC_JWK` | no | `generate-env.mjs` | Signing key id and public key, `<S>` in `WELDALL LLM ARTIFACTS` |
| `<S>_SIGNING_PRIVATE_JWK` | yes | `generate-env.mjs` | Signing private key, same three services |

## Connectors

`TRIAL_CONNECTORS` is a JSON array; the bootstrap creates each entry as an enabled connector, so the
tester needs no own OAuth app. Every signed-in person of the company may connect (no required
scopes). Each connector is created once, when no connector with its key exists: a redeploy, also
with another secret, changes nothing, and a connector the admin changed stays. One the admin
deleted comes back with the next redeploy. Rotating the Microsoft, Google or Atlassian client secret therefore needs the
connector secret updated in each running trial instance's admin UI; a redeploy does not overwrite it.

| Entry | Connector |
|---|---|
| `{"type":"atlassian-mcp"}` | `atlassian-mcp` "Atlassian": every Atlassian MCP permission allowed, reading and searching preselected; the client registers itself on the first connect |
| `{"type":"atlassian","clientId":"<id>","clientSecret":"<secret>","redirectUri":"https://<host>/<path>"}` | `atlassian` "Atlassian": `clientId` and `clientSecret` belong to the operator's Atlassian OAuth 2.0 (3LO) app; `redirectUri` is its registered callback, which forwards to this instance. Only Atlassian accounts of `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS` can connect, to any Jira and Confluence site they reach. The classic scopes for reading, searching and writing in Jira and Confluence are allowed (no project or global administration); reading and searching are preselected. The secret is stored sealed with `WELDALL_CREDENTIAL_ENCRYPTION_KEY` |
| `{"type":"microsoft","tenantId":"<guid>","clientId":"<guid>","clientSecret":"<secret>"}` | `microsoft` "Microsoft 365": `tenantId` is the tester's own Entra tenant; `clientId` and `clientSecret` belong to the operator's multi-tenant Entra app. People of the tester's tenant connect, once the tester's admin consented to the operator's app. Every delegated permission Weldall offers except `Sites.Selected` is allowed; the operator's app must have exactly these consented. The secret is stored sealed with `WELDALL_CREDENTIAL_ENCRYPTION_KEY` |
| `{"type":"google","clientId":"<id>","clientSecret":"<secret>","redirectUri":"https://<host>/<path>"}` | `google-workspace` "Google Workspace": `clientId` and `clientSecret` belong to the operator's Google OAuth app; `redirectUri` is its registered callback, which forwards to this instance. Only Google accounts of `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS` can connect. Every permission Weldall offers except BigQuery, Google Ads, `gmail.modify` and full `calendar` is allowed; reading mail and Drive, calendars and events, Docs and Sheets are preselected. The secret is stored sealed with `WELDALL_CREDENTIAL_ENCRYPTION_KEY` |

Each type at most once. An invalid list stops the bootstrap before it writes anything, naming the
problem, never a value.

## Artifacts image

`compose.yaml` pins `<DEMO_IMAGE_REPOSITORY>/weldall-artifacts:<version>` by digest. The source repository
seibert-external/weldall-artifacts is private; the operator builds a release for `linux/amd64` with its
Dockerfile and pushes it to the registry. Another build has another digest: change both together.

## Local check

Build the two images and push them to a throwaway local registry (images are pulled by digest,
and only a registry gives one), then start the stack with dummy login values. The issuer must
answer OIDC discovery, so the check uses Google's; nobody can sign in with the dummy client:

```sh
src="$(grep -oE 'https://github.com/seibert-external/weldall.git#[0-9a-f]{40}' compose.yaml)"
docker run -d --rm --name trial-registry -p 127.0.0.1:5055:5000 registry:2
docker build -f services/node/Dockerfile -t localhost:5055/local/weldall-examples-node:local .
docker build -f bootstrap/Dockerfile --build-context weldall-source="$src" -t localhost:5055/local/weldall-examples-bootstrap:local .
digest() {
  docker push -q "localhost:5055/local/weldall-examples-$1:local" >/dev/null
  docker image inspect -f '{{index .RepoDigests 0}}' "localhost:5055/local/weldall-examples-$1:local" | cut -d@ -f2
}
(umask 077; node trial/generate-env.mjs > .env.trial)
echo "DEMO_NODE_DIGEST=$(digest node)" >> .env.trial
echo "DEMO_BOOTSTRAP_DIGEST=$(digest bootstrap)" >> .env.trial
cat >> .env.trial <<'EOF'
DEMO_IMAGE_REPOSITORY=localhost:5055/local
DEMO_IMAGE_TAG=local
TRIAL_PREFIX=acme
TRIAL_DOMAIN=weldall.example.com
WELDALL_INSTALL_ADMIN_EMAIL=admin@acme.example
WELDALL_INSTALL_OIDC_ISSUER=https://accounts.google.com
WELDALL_INSTALL_OIDC_CLIENT_ID=dummy
WELDALL_INSTALL_OIDC_CLIENT_SECRET=dummy
WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS=acme.example
LLM_UPSTREAM_KEY=dummy
EOF
docker compose -p weldall-trial --env-file .env.trial -f trial/compose.yaml up -d --pull missing --wait
docker compose -p weldall-trial --env-file .env.trial -f trial/compose.yaml logs weldall | grep environment_completed
docker compose -p weldall-trial --env-file .env.trial -f trial/compose.yaml logs bootstrap
docker compose -p weldall-trial --env-file .env.trial -f trial/compose.yaml down -v && rm .env.trial
docker stop trial-registry
```

Expected: every service healthy, `bootstrap` exited with code 0 and logged
`Model relay and trial defaults configured.`, and the log line
`login.installation.environment_completed` (the installation is done and `/setup` is closed).
