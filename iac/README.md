# Client policy as code

`weldall.yml` holds the demo's client policy (`cli.policy`): where the mobile app fetches its model key and which model it offers. Resources, scopes and groups come from the seed in `bootstrap/seed.mjs`, not from here. Nothing in this folder is applied by a deploy; the operator applies it.

## Before the first plan

The seed never sets a logo, so `logoUrl` is `""`. `cli.policy` replaces the whole policy and `logoUrl` is required, and an empty value deletes a set logo. Read the current logo in Admin -> CLI and put it into `weldall.yml`. The plan output must then show no logo change.

## Apply

Run with the pinned CLI inside `iac/`:

```sh
npx @weldall/cli@0.24.1 validate   # local, no server
npx @weldall/cli@0.24.1 plan       # read the diff, check the logo
npx @weldall/cli@0.24.1 up
```

`plan` and `up` need a machine client with the scope `weldall:iac`, registered in Admin -> Machine clients. The CLI reads it from these environment variables (names only):

- `WELDALL_M2M_CLIENT_ID`
- `WELDALL_M2M_KID`
- `WELDALL_M2M_PRIVATE_JWK`
- `WELDALL_M2M_PUBLIC_JWK`

The private key lives only in the operator's Keychain. Never put a key in this repo.

`weldall.lock.yml` is the CLI's state file (workspace id, observed revision, object hashes) and holds no secret. Commit it.
