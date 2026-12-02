# Client policy as code

`weldall.yml` holds the demo's client policy (`cli.policy`): where the mobile app fetches its model key and which model it offers. Resources, scopes and groups come from the seed in `bootstrap/seed.mjs`, not from here. Nothing in this folder is applied by a deploy; the operator applies it.

## Logo

The seed never sets a logo, so `logoUrl` is `""`. `cli.policy` replaces the whole policy, `logoUrl` is required, and an empty value deletes a set logo. `darkLogoUrl` stays untouched when left out.

`plan` only prints `update cli.default` with no field diff, so it cannot show a logo change. Before `up`, copy the exact logo address from Admin -> CLI into `weldall.yml`. After `up`, confirm in Admin -> CLI that the logo is unchanged.

## Apply

Run with the pinned CLI inside `iac/`:

```sh
npx @weldall/cli@0.24.1 validate   # local, no server
npx @weldall/cli@0.24.1 plan       # shows only "update cli.default"
npx @weldall/cli@0.24.1 up
```

`plan` and `up` need a machine client with the scope `weldall:iac`, registered in Admin -> Machine clients. The CLI reads it from these environment variables (names only):

- `WELDALL_M2M_CLIENT_ID`
- `WELDALL_M2M_KID`
- `WELDALL_M2M_PRIVATE_JWK`
- `WELDALL_M2M_PUBLIC_JWK`

The private key lives only in the operator's Keychain. Never put a key in this repo.

`weldall.lock.yml` is the CLI's state file (workspace id, observed revision, object hashes) and holds no secret. Commit it.
