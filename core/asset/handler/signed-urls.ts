import type { Context, Hono, MiddlewareHandler } from "hono";
import { describeRoute } from "hono-openapi";
import { invalidField, problem } from "../../errors";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { mintPrefix, mintResponse, planMint } from "../../access/mint";
import { toUnixSeconds } from "../../access/token";
import { createSignedUrlBodySchema, signedUrlSchema } from "../../../shared/api";
import { idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";
import { signedUrlExamples } from "../../openapi-examples";

/** Where `createApp` mounts the route's CORS, ahead of auth. */
export const SIGNED_URLS_PATH = "/api/v1/assets/:id/signed-urls";

/**
 * CORS for the mint route (ADR-014 §4 Mint). The proof is a bearer the caller
 * attaches, so `*` gives no origin anything a cookie would. It runs before auth
 * and tenancy so their refusals, and `onError`'s 503, are readable too.
 */
export const signedUrlCors: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Max-Age": "86400",
    });
  }
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Access-Control-Expose-Headers", "Retry-After");
};

function tokensOff(c: Context<AppEnv>): Response {
  return problem(c, "delivery_tokens_unavailable", "Delivery tokens are not configured");
}

/** Hono's json validator's own test, so the two agree on what counts as JSON. */
const JSON_CONTENT_TYPE = /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=([^;]+))*$/;

/**
 * The json validator treats a body of any other type as `{}`, which here would
 * mint a whole-asset, unpinned token the caller never asked for. An empty body
 * still means the defaults.
 */
const refuseNonJsonBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  const type = c.req.header("Content-Type");
  if ((!type || !JSON_CONTENT_TYPE.test(type)) && (await c.req.text()) !== "") {
    return invalidField(c, "Content-Type", "The body must be JSON (Content-Type: application/json)", "invalid_format");
  }
  await next();
};

export function registerSignedUrlsRoute(app: Hono<AppEnv>) {
  app.post("/:id/signed-urls",
    describeRoute({
      tags: ["Assets"],
      summary: "Mint a delivery token",
      description: [
        "Sign a delivery token (ADR-014 §4) for a path prefix inside the asset. A restricted asset's files accept it as the `serve_token` query parameter or the `X-Serve-Token` header, on the apex and on site hosts.",
        "",
        "`id` is an asset ID or a version ID. A version ID pins the token to that version, and so does `versionId` in the body. An unpinned token follows the asset to every version.",
        "",
        "The caller needs `read_asset` on the asset. Public and restricted assets mint; password-protected ones do not.",
        "Every response, preflights and refusals included, carries `Access-Control-Allow-Origin: *` and no credentials header.",
      ].join("\n"),
      responses: {
        200: jsonResponse("The token and a URL template for it", signedUrlSchema, signedUrlExamples),
        400: jsonError("Malformed JSON (`invalid_json`), an invalid Content-Type or field including a `versionId` that conflicts with the URL (`invalid_request`), or a password-protected asset (`asset_password_protected`)"),
        404: jsonError("Asset not found (`asset_not_found`) or the requested `versionId` does not belong to this asset (`version_not_found`)"),
        501: jsonError("Delivery tokens are not configured (`delivery_tokens_unavailable`)"),
      },
    }),
    async (c, next) => (c.get("deliveryTokens") ? next() : tokensOff(c)),
    param(idParamSchema),
    refuseNonJsonBody,
    jsonBody(createSignedUrlBodySchema),
    async (c) => {
      const tokens = c.get("deliveryTokens");
      if (!tokens) return tokensOff(c);
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const prefix = mintPrefix(body.prefix ?? "");
      if (prefix === null) return invalidField(c, "prefix", "Invalid prefix");

      const resolved = await c.get("versions").findServed(id);
      const access = await authorizeAsset(accessCtx(c), resolved?.asset ?? null, "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const now = toUnixSeconds(Date.now());
      const plan = planMint({
        asset,
        urlVersionId: asset.id === id ? null : id,
        bodyVersion: body.versionId === undefined
          ? null
          : { id: body.versionId, found: await c.get("versions").find(body.versionId) },
        prefix,
        expiresIn: body.expiresIn,
        byServiceClient: c.get("user")?.clientId !== undefined,
        now,
      });
      if (!plan.ok) return "field" in plan ? invalidField(c, plan.field, plan.detail) : problem(c, plan.code, plan.detail);

      const token = await tokens.sign(plan.claims, now);
      return c.json(mintResponse(token, plan.claims, c.get("baseUrl")), 200);
    },
  );
}
