<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/weldall-on-dark.png" />
    <img alt="Weldall" src="docs/assets/weldall.png" width="364" height="50" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/seibert-external/weldall/blob/main/LICENSE"><img alt="License: FSL-1.1-ALv2" src="https://img.shields.io/badge/license-FSL--1.1--ALv2-blue.svg" /></a>
  <a href="https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-04"><img alt="ID-JAG" src="https://img.shields.io/badge/OAuth-ID--JAG-8b5cf6" /></a>
  <a href="https://datatracker.ietf.org/doc/html/draft-parecki-oauth-jwt-dpop-grant-01"><img alt="JWT DPoP Grant" src="https://img.shields.io/badge/OAuth-JWT%20DPoP%20Grant-8b5cf6" /></a>
  <a href="https://www.rfc-editor.org/rfc/rfc9449.html"><img alt="RFC 9449 DPoP" src="https://img.shields.io/badge/RFC-9449%20DPoP-2563eb" /></a>
  <a href="https://www.rfc-editor.org/rfc/rfc8252.html"><img alt="RFC 8252" src="https://img.shields.io/badge/RFC-8252%20Native%20Apps-2563eb" /></a>
  <a href="https://docs.weldall.ai"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.weldall.ai-6366f1" /></a>
</p>

---

# Weldall reference deployment

This is an example of how to set up services for [Weldall](https://weldall.ai), and the public demo
behind "Demo verbinden" in the Weldall Client. It runs on Docker Compose and contains an authorization
server, six read-only resource servers in two languages, a model relay and a group provider for memberships. The
product itself lives in [seibert-external/weldall](https://github.com/seibert-external/weldall).

The data belongs to an invented German company, Brakenstedt Antriebstechnik GmbH: a contract
register, a CRM with pipeline, a ticket system, a wiki and a shared sales mailbox. All names are
invented and the records refer to each other: a contract's `customerId` is a CRM organisation, a
ticket names its contract, a mail points to its ticket, contract and deal.

<p align="center">
  <img alt="Component overview: an employee and their agent sign in at the Weldall authorization server and call the contracts, crm, tickets, wiki and mail APIs; Weldall stores state in PostgreSQL, the APIs keep single-use proofs in Redis, and mail is the group provider." src="docs/overview.svg" width="1160" />
</p>

## Services

| Service | Role | What it shows about a deployment |
|---|---|---|
| `weldall` | Authorization server and admin UI, built unmodified from pinned Weldall 0.16.0 source | Upstream runs as one container against PostgreSQL with a public HTTPS origin, an ES256 signing key, a credential-encryption key and an independent connector key-encryption key. Sign-in providers are database rows configured once at `/setup`. Migrations run on start. |
| `contracts` | Contract register (TypeScript/Hono), 18 contracts with clauses | HTTP API plus native MCP with an MCP App: deadline radar and contract dossier. |
| `crm` | CRM (TypeScript/Hono): 12 organisations, contacts, history, 14 deals | HTTP API plus native MCP with an MCP App: pipeline board and deal detail. |
| `tickets` | Ticket system (TypeScript/Hono), 13 Jira-like tickets with SLA and history | HTTP API plus native MCP with an MCP App: ticket card and ticket list. |
| `wiki` | Wiki (TypeScript/Hono), 10 Confluence-like pages in 4 spaces | HTTP API only. |
| `mail` | Shared sales mailbox (Python/FastAPI), 12 messages | The Python SDK, and the group provider interface: the authorization server calls a Token-authenticated directory on this service to resolve group membership. |
| `praxis` | Practice management of an invented dental practice in Brakenstedt (TypeScript/Hono): 140 patients with prophylaxis recall, an appointment book for three practitioners | HTTP API plus native MCP with an MCP App: recall cockpit, week plan, no-shows and patient card. For customer demos: only the `praxis-demo` group reads it, not `demo-readers`. |
| `llm` | Model relay for the mobile app (TypeScript/Hono) | Weldall issues a 24 h app key (scope `llm-proxy:key`, group `model-demo`); the relay forwards chat and dictation to the model server with per-account and demo-wide daily limits. Reports of answers ("Problem melden") go to `/launcher/v1/weldall/report` and on to Telegram. |
| `dex` | Second sign-in provider with three fixed password accounts | For app review and monitoring, where CSG sign-in has no passwords. See "Password accounts (Dex)". |
| `postgres` | Database | Stores users, grants, resources, skill catalogs and audit records. |
| `redis` | Replay store | DPoP proofs are single-use. The APIs stop answering when Redis is unreachable. |
| `bootstrap` | One-shot job that exits 0 | Registers resources, scopes and the `demo-readers`, `praxis-demo` and `model-demo` groups in one transaction. The same changes are available in the admin UI. |

The six Node services share one image (`services/node`); the container argument picks the service.

The data exists in German and English with the same records, IDs, figures and dates. Every MCP tool
takes `language` (`de` by default, `en`); the model passes the language the user writes in, and the
text result, the records and the view follow it. HTTP routes take `?lang=en`. Codes that filters use
stay German in both languages (ticket status and priority, pipeline stage IDs, wiki space keys, mail
folders); views and English text results show English labels for them. Skills and tool descriptions
are German.

Dates move with the calendar so the demo does not age. Records are written as of 28 October 2026 and
move by whole days, and the demo clock stands at 11:30 every day: a deadline "in 3 days" and an SLA
with 3:40 h left read the same on any day and at any hour.

## Password accounts (Dex)

CSG sign-in has no passwords, so app reviewers and monitoring cannot use it. `dex` is a second OIDC
login provider with three fixed accounts: `review@`, `monitor@` and `team@weldall-demo-login.public.seibert.diy`.
Register it in the Weldall admin UI as a login provider (issuer `https://weldall-demo-login.public.seibert.diy`,
client id `DEX_CLIENT_ID`, client secret `DEX_CLIENT_SECRET`, allowed email domain
`weldall-demo-login.public.seibert.diy`) and put the callback URL the admin UI shows into `redirectURIs`
of `dex/config.yaml` (Dex does not expand env there). Accounts keep the read-only demo data, nothing more.

Set `DEX_CLIENT_SECRET` (generated by `npm run generate-env`) and `DEX_HASH_REVIEW`, `DEX_HASH_MONITOR`,
`DEX_HASH_TEAM` as runtime variables in Coolify. Dex refuses to start when one is unset. Make a hash
without writing the password to a file, argv or shell history (type it at the prompt):

```sh
htpasswd -inBC 10 "" | tr -d ':\n'
```

To add an account: add an entry with a fresh `userID` and `hashFromEnv` to `staticPasswords` in
`dex/config.yaml` and `dex/config.local.yaml`, add the variable to the `dex` service in `compose.yaml`
and `.env.example`, and redeploy. Locally the issuer is `https://login.seibert.localdev` and the
accounts end in `@login.seibert.localdev`.

## Skills

| Resource | Skills (start skills first) |
|---|---|
| `contracts` | `start-fristen` „Welche Verträge laufen bis Jahresende aus?“ · `renewals` · `review` · `by-account` |
| `crm` | `start-pipeline` „Wie steht unsere Vertriebspipeline?“ · `start-kundenbriefing` „Bereite mich auf den Termin mit der Papierfabrik Rehwinkel vor“ · `briefing` · `pipeline` |
| `tickets` | `start-stoerungen` „Welche Störungen sind gerade kritisch?“ · `ticket-status` · `customer-tickets` |
| `wiki` | `search` |
| `mail` | `start-postfach` „Was ist heute im Vertriebspostfach wichtig?“ · `search` |
| `praxis` | `start-recall` „Wen laden wir diese Woche zur Prophylaxe ein?“ · `start-luecken` „Wo sind nächste Woche noch Lücken im Kalender?“ · `start-ausfaelle` „An welchen Tagen fallen die meisten Termine aus?“ · `patient` |

Start skills carry the tag `start`; their title is the prompt to try.

## MCP Apps

`contracts`, `crm`, `tickets` and `praxis` serve native MCP at `/api/mcp` with one view each
(`ui://weldall/contracts`, `ui://weldall/pipeline`, `ui://weldall/tickets`, `ui://weldall/praxis`). The view HTML is a
static shell; records arrive with the tool result, so the HTML never carries data. The browser code in
`services/node/view` is public, plain ES modules from the resource's own origin (no CDN, no build
step, no `fetch`): `connectDomains` stays empty. Charts and gauges are
plain DOM and SVG. Surfaces, radii and fonts follow the host's MCP style variables, with light and dark
fallbacks; one accent draws the charts, and red, amber and green mark status only. Views call only
their own read tools (open a contract, a deal, a ticket); other actions go through the host: a prompt
into the chat, model context, and a calendar file (`.ics`) through the host's download dialog. Text-only
clients get the same content as text.

Views need a client with the Weldall MCP Apps bridge and Weldall CLI 0.22.1 or newer.

To work on a view, start the Node services with the development-only MCP entry and point the
[Weldall App Devhost](https://github.com/seibert-external/weldall-app-devhost) at it:

```sh
cd services/node && NODE_ENV=development WELDALL_DEV_MCP=1 npx tsx watch src/dev.ts
npx github:seibert-external/weldall-app-devhost --target http://localhost:4101/dev/mcp --name Verträge
```

`/dev/mcp` answers 404 unless both variables are set; containers never set them.

## Deploy

1. `npm run generate-env` writes `.env` with new ES256 keys and random secrets, mode `0600`. It does
   not overwrite an existing file. An existing deployment keeps its keys: compare it with
   `.env.example`, generate a scratch file in another checkout and copy over only the variables it lacks.
   Compose stops with `Required` on any that are missing.
2. Set `WELDALL_ISSUER`, `CONTRACTS_ORIGIN`, `CRM_ORIGIN`, `TICKETS_ORIGIN`, `WIKI_ORIGIN`,
   `MAIL_ORIGIN`, `PRAXIS_ORIGIN` and `LLM_ORIGIN` to eight distinct HTTPS origins without a trailing slash.
   `PRAXIS_DEMO_MEMBERS` lists the emails that may read the dental practice (comma-separated;
   empty: nobody). `MODEL_DEMO_MEMBERS` lists the emails that get a model key (`model-demo`), same
   format. The model relay `llm` also needs `LLM_UPSTREAM_KEY` as a runtime variable in
   Coolify; it never goes into a file in git, and the relay does not start without it.
   `LLM_REPORT_TELEGRAM_TOKEN` and `LLM_REPORT_TELEGRAM_CHAT` (runtime, optional) turn on the report route.
   `LLM_MAX_TOKENS` (optional, default `32768`) caps the tokens of one answer, reasoning included.
3. Deploy `compose.yaml`. In Coolify: build pack *Docker Compose*, compose location `/compose.yaml`,
   domains on `weldall:3000`, `contracts:3001`, `crm:8000`, `tickets:3003`, `wiki:3004`,
   `mail:8000`, `praxis:3005`, `llm:3006` and `dex:5556` (host `weldall-demo-login.public.seibert.diy`). `postgres`, `redis` and `bootstrap` belong to this Compose project; they need neither
   a domain nor a separate database resource.
4. Open `https://<WELDALL_ISSUER>/setup` and register an OIDC provider. The form displays the
   callback URL to register with the provider. Authorization answers `503` until this step is done.
5. Point the CLI at the deployment: `weldall config set-issuer https://<WELDALL_ISSUER>`, then
   `weldall login` and `weldall skills list`.

Before the demo is open to everyone, publish the privacy notice and retention policy:
[German](docs/datenschutz.md), [English](docs/privacy.md).

## Trial instances

[`trial/compose.yaml`](trial/compose.yaml) runs one 14-day trial per company from prebuilt images:
Weldall with the company's own login and the model relay, without the demo company. Setup, domains
and the full variable list: [trial/README.md](trial/README.md).

The images `weldall-examples-node` (the trial runs its `llm` relay) and `-bootstrap` are not published
from here. The operator builds them from a commit of this repository, pushes them to its own registry
under `DEMO_IMAGE_REPOSITORY` with the tag `sha-<commit>`, and sets both variables per instance.
[`.github/workflows/images.yml`](.github/workflows/images.yml) builds them and `-mail` on every pull
request, so a Dockerfile change cannot break that build unnoticed. `compose.yaml` keeps building from
source, so local changes and the live demo never wait for an image.

## Limitations

- Use a dedicated database. The example records and the reader policy are not suitable for an
  existing instance.
- Signing keys, both encryption keys, the PostgreSQL volume and the Redis volume stay unchanged
  across deployments.
- Back up PostgreSQL and Redis together. Losing replay history makes already-used proofs reusable.
- The `demo-readers` group maps every verified email to read-only access on the five company APIs; the dental practice is limited to `PRAXIS_DEMO_MEMBERS`. It is an
  example policy, not an identity check. Publish the privacy notice and retention policy first
  ([German](docs/datenschutz.md), [English](docs/privacy.md)).
- Deleting the application resource in Coolify runs `docker compose down -v` and removes all state.
  A redeploy does not.

Checks: `npm run check`. In `services/mail`: `uv run ruff format --check . && uv run ruff check . && uv run pytest -q`.
Containers: `node scripts/test-containers.mjs`; the whole local stack behind Caddy: `node test/local.integration.mjs`.

`package.json` overrides `zod` (≥ 4.6.6, GHSA-mrhx-c7xc-m3w5; `@weldall/sdk` 0.12.2 pins 4.4.3) and
`hono` (4.13.14) for every dependency.
