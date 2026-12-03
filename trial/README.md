# Trial instance

`trial/compose.yaml` runs one Weldall trial for one company: the Weldall server, the demo company
Brakenstedt Antriebstechnik (contracts, crm, tickets, wiki, mail, praxis), the model relay `llm`,
PostgreSQL, Redis and the bootstrap job. It differs from the demo in `../compose.yaml`:

- Nothing is built on deploy. Weldall comes from `seibertgroup/weldall`, the demo services from
  the operator's own registry: build the three images from this repository's Dockerfiles (see
  [Local check](#local-check)) and push them to `<DEMO_IMAGE_REPOSITORY>/weldall-examples-<name>:sha-<commit>`.
- No Dex and no Caddy. Login is the trial company's OIDC provider, installed from
  `WELDALL_INSTALL_*` on the first start. Coolify routes one domain per service.
- Every person whose email domain is in `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS` gets the
  demo company with `weldall:login` (group `demo-readers`) and model access `llm-proxy:key`
  (group `model-demo`). The login provider lets in nobody else.
- The relay forwards to SeibertGPT's OpenAI-compatible API with one SeibertGPT key per instance.
- `bootstrap` writes the default client policy once (only while none is set): model provider
  `weldall` with the model `weldall-demo`, key route `https://<p>-llm.<d>/launcher/v1/weldall/key`
  on host `<p>-llm.<d>`. The desktop app sends chats to `https://<p>-llm.<d>/v1/chat/completions`.

Weldall installs from `WELDALL_INSTALL_*` on the first start (0.13.0 and later) and checks the
issuer through OIDC discovery first; an issuer it cannot discover stops the start. The
`seibertgroup/weldall` tag and the source pin in `../compose.yaml` move together.

## Deploy

1. `node trial/generate-env.mjs` prints the 31 per-instance secrets as env lines.
   Write them only into the instance's runtime environment. Generate once per instance; the keys
   and passwords must stay unchanged for the instance's lifetime.
2. Set the variables below. Coolify: build pack *Docker Compose*, compose location
   `/trial/compose.yaml`, every variable runtime-only (there is no build).
3. Domains, with `<p>` = `TRIAL_PREFIX` and `<d>` = `TRIAL_DOMAIN`:

   | Service | Port | Domain |
   |---|---|---|
   | `weldall` | 3000 | `https://<p>.<d>` |
   | `contracts` | 3001 | `https://<p>-contracts.<d>` |
   | `crm` | 8000 | `https://<p>-crm.<d>` |
   | `tickets` | 3003 | `https://<p>-tickets.<d>` |
   | `wiki` | 3004 | `https://<p>-wiki.<d>` |
   | `mail` | 8000 | `https://<p>-mail.<d>` |
   | `praxis` | 3005 | `https://<p>-praxis.<d>` |
   | `llm` | 3006 | `https://<p>-llm.<d>` |

4. Register `https://<p>.<d>/api/auth/callback/00000000-0000-4000-8000-000000000001` (or a
   wildcard covering it) with the OIDC client. The admin signs in at `https://<p>.<d>`.

## Variables

Build-time: none. All variables are runtime variables.

| Variable | Secret | Source | Meaning |
|---|---|---|---|
| `DEMO_IMAGE_REPOSITORY` | no | provisioning | Registry path that holds `weldall-examples-node`, `-mail` and `-bootstrap`, e.g. `registry.example.com/acme` |
| `DEMO_IMAGE_TAG` | no | provisioning | Demo image tag `sha-<commit>`: the same commit `trial/compose.yaml` is deployed from, so server and bootstrap schema match |
| `TRIAL_PREFIX` | no | provisioning | Host prefix of the instance, e.g. the company slug |
| `TRIAL_DOMAIN` | no | provisioning | Parent domain covered by the edge wildcard certificate |
| `WELDALL_INSTALL_ADMIN_EMAIL` | no | provisioning | First admin, the person who started the trial |
| `WELDALL_INSTALL_OIDC_ISSUER` | no | provisioning | OIDC issuer of the login provider |
| `WELDALL_INSTALL_OIDC_CLIENT_ID` | no | provisioning | OIDC client id |
| `WELDALL_INSTALL_OIDC_CLIENT_SECRET` | yes | provisioning | OIDC client secret |
| `WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS` | no | provisioning | Company domain(s), comma-separated: who may sign in and who gets model access |
| `LLM_UPSTREAM_KEY` | yes | provisioning | SeibertGPT key of this instance |
| `LLM_UPSTREAM_URL` | no | default `https://api.seibert.ai/v1` | OpenAI-compatible upstream |
| `LLM_UPSTREAM_MODEL` | no | default `deepseek-v4-flash` | Upstream model alias |
| `LLM_LIMIT_ACCOUNT` | no | default `1000` | Requests per person per UTC day |
| `LLM_LIMIT_DEMO` | no | default `3000` | Requests per instance per UTC day |
| `PRAXIS_DEMO_MEMBERS` | no | default empty | Emails that may read the dental practice |
| `POSTGRES_PASSWORD` | yes | `generate-env.mjs` | Database password |
| `REDIS_PASSWORD` | yes | `generate-env.mjs` | Redis password |
| `BETTER_AUTH_SECRET` | yes | `generate-env.mjs` | Session secret |
| `WELDALL_SETUP_TOKEN` | yes | `generate-env.mjs` | Token for the browser `/setup` fallback |
| `WELDALL_CREDENTIAL_ENCRYPTION_KEY` | yes | `generate-env.mjs` | Encrypts provider secrets |
| `WELDALL_CONNECTOR_KEK` | yes | `generate-env.mjs` | Wraps connector data keys |
| `DEMO_GROUP_PROVIDER_TOKEN` | yes | `generate-env.mjs` | Weldall's token for the group provider on `mail` |
| `<S>_SIGNING_KID`, `<S>_SIGNING_PUBLIC_JWK` | no | `generate-env.mjs` | Signing key id and public key, `<S>` in `WELDALL CONTRACTS CRM TICKETS WIKI MAIL PRAXIS LLM` |
| `<S>_SIGNING_PRIVATE_JWK` | yes | `generate-env.mjs` | Signing private key, same eight services |

## Local check

Build the three images under a local tag, then start the stack with dummy login values. The issuer
must answer OIDC discovery, so the check uses Google's; nobody can sign in with the dummy client:

```sh
src="$(grep -oE 'https://github.com/seibert-external/weldall.git#[0-9a-f]{40}' compose.yaml)"
docker build -f services/node/Dockerfile -t local/weldall-examples-node:local .
docker build -f services/mail/Dockerfile -t local/weldall-examples-mail:local .
docker build -f bootstrap/Dockerfile --build-context weldall-source="$src" -t local/weldall-examples-bootstrap:local .
(umask 077; node trial/generate-env.mjs > .env.trial)
cat >> .env.trial <<'EOF'
DEMO_IMAGE_REPOSITORY=local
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
docker compose -p weldall-trial --env-file .env.trial -f trial/compose.yaml down -v && rm .env.trial
```

Expected: every service healthy, `bootstrap` exited with code 0, and the log line
`login.installation.environment_completed` (the installation is done and `/setup` is closed).
