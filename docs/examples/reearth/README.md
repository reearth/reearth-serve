# Re:Earth deployment values

Serve stays a generic DAM. This page lists the values the Re:Earth deployment sets on top of the defaults.

## Endpoint

The API and the UI run at `https://serve.reearth.land`. Point the CLI at it:

```bash
REEARTH_SERVE_ENDPOINT=https://serve.reearth.land reearth-serve upload ./data.geojson
```

## Site hosts

Site hosts are off (`SITE_HOST_SUFFIX` unset).

`serve.reearth.land` sits on the registrable domain `reearth.land`, so any
suffix under it, such as `.serve.reearth.land`, would be the same site as the
API. Serve refuses to start when `SITE_REGISTRABLE_DOMAIN` is `reearth.land`
and `BASE_URL` is `https://serve.reearth.land` (ADR-014 §8). Turning site
hosts on needs one of:

- a separate registrable domain for sites, with `SITE_HOST_SUFFIX` under it
  and `SITE_REGISTRABLE_DOMAIN` set to it, or
- a Public Suffix List entry for the sites domain, with
  `SITE_DOMAIN_IS_PUBLIC_SUFFIX=true`.

The choice, the domain registration, the wildcard DNS record, the
certificate and the Worker route are operator steps. The neutral recipe is
the site-host comment in `wrangler.toml` and the "Site hosts" paragraph of the
main README.

## Delivery tokens

Whether `DELIVERY_TOKEN_KEYS` is set in production is an operator setting this
repository does not record. Set it with `wrangler secret put
DELIVERY_TOKEN_KEYS`.

## Accounts

The Re:Earth deployment takes workspaces, members and decisions from Re:Earth Accounts. In each environment, set `EXTERNAL_DIRECTORY_URL` to that environment's accounts API base URL, the origin that serves `/api/users/me`. [`adapters/external-directory/README.md`](../../../adapters/external-directory/README.md) describes the setting and its startup errors.

Do these shared-environment steps in order, for each environment, before you set `EXTERNAL_DIRECTORY_URL`:

1. Add a `serve` policy target to `.github/workflows/build_cerbos_policies.yml` in reearth-cloud, through that repository's own review.
2. Deploy the `serve` policy. Run `build_cerbos_policies.yml` with `app_type=serve` as a dry run and confirm it lists only `serve_*.yaml` files. Then do the real run and redeploy Cerbos with `deploy_cerbos.yml`.
3. Make accounts trust Serve's tokens. Set Serve's issuer and audience in accounts through `REEARTH_AUTH_ISS` and `REEARTH_AUTH_AUD`, or an entry in `REEARTH_AUTH`. The issuer must match the token's `iss` exactly, trailing slash included. Without it every Serve caller gets `401`.
4. Confirm that accounts has `REEARTH_ACCOUNTS_SIGNUP_SECRET` set. Without it, `POST /api/users/signup-oidc` accepts any caller and any `sub`, so anyone could claim the accounts user for a Serve identity before its owner signs up.
5. Confirm with the accounts owners that per-project roles will read `resource_id`. If they choose another name, `RESOURCE_ID_FIELD` in `adapters/external-directory/client.ts` changes.
6. Check that `OIDC_AUDIENCE` is set, then set `EXTERNAL_DIRECTORY_URL` with `npx wrangler secret put EXTERNAL_DIRECTORY_URL`. If the environment already sets `ACCOUNTS_URL`, keep it and follow [Renaming `ACCOUNTS_URL`](../../../adapters/external-directory/README.md#renaming-accounts_url), because an older release reads only that name after a rollback. Accounts mode starts on fresh Serve data, so do this only once the environment's data question is settled.
