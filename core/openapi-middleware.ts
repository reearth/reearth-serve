import type { generateSpecs } from "hono-openapi";
import { MAX_BODY_BYTES, takesFile } from "./body-limit";
import { bindsCaller, TENANCY_RETRY_AFTER_SECONDS } from "./tenancy/middleware";

const invalid = "Invalid field, header or parameter (`invalid_request`).";
const incomplete = "The request body ended early (`body_incomplete`).";
const malformed = "Malformed JSON (`invalid_json`).";
const credentials = "Invalid bearer token (`invalid_token`), unknown account (`unknown_account`), or malformed session ID without a bearer token (`invalid_session`).";
const blocked = "The server blocks requests from this address (`address_blocked`).";
const busy = "On Node, a write can also return `server_busy` when too many bodies arrive at once.";

// Match the handler's short description before publishing the additional middleware errors.
export const middlewareErrors = {
  BadRequest: { route: "Bad request", description: invalid },
  Unauthorized: {
    route: "Authentication required",
    description: "Sign-in required (`authentication_required`). " + credentials,
  },
  UploadUnauthorized: {
    route: "Anonymous upload disabled, or invalid token / session ID",
    description: "Anonymous uploads disabled (`authentication_required`). " + credentials,
  },
  Forbidden: { route: "Forbidden", description: "Permission denied (`permission_denied`). " + blocked },
  WebhookChangeUnavailable: {
    route: "The server is busy, access could not be checked, or the host of a given url could not be looked up. The code says which",
    description: "Authorization is unavailable or the webhook host lookup failed. " + busy,
  },
};

type Spec = Awaited<ReturnType<typeof generateSpecs>>;

export function declareMiddlewareErrors(spec: Spec): void {
  const response = (description: string) => ({
    description,
    content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
  });
  const ref = (name: string) => ({ $ref: "#/components/responses/" + name });
  const retryAfter = { type: "integer", const: TENANCY_RETRY_AFTER_SECONDS } as const;
  spec.components ??= {};
  spec.components.responses = {
    ...spec.components.responses,
    AddressBlocked: response(blocked),
    BadWriteRequest: response(invalid + " " + incomplete),
    BadJsonRequest: response(invalid + " " + malformed + " " + incomplete),
    InvalidCredentials: response(credentials),
    BodyTimeout: response("The request body took too long to arrive (`body_timeout` on Node)."),
    BodyTooLarge: response(`The request body is larger than ${MAX_BODY_BYTES} bytes`),
    InternalError: response("Internal server error (`internal_error`)."),
    TenancyUnavailable: {
      ...response("Authorization service unavailable (`authorization_unavailable`). " + busy),
      headers: {
        "Retry-After": {
          description: "Seconds to wait before retrying when authorization is unavailable",
          schema: retryAfter,
        },
      },
    },
  };
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(item ?? {})) {
      if (!op || typeof op !== "object" || !("responses" in op) || !op.responses) continue;
      const replies = op.responses;
      if (!path.startsWith("/api/v1/")) {
        replies[500] ??= {
          description: "Internal server error",
          content: {
            "text/plain": { schema: { type: "string" } },
            "application/json": { schema: { $ref: "#/components/schemas/Error" } },
          },
        };
        continue;
      }
      replies[403] ??= ref("AddressBlocked");
      replies[500] ??= ref("InternalError");
      if (!bindsCaller(path)) continue;
      if (/^\/api\/v1\/(me|projects|workspaces)(\/|$)/.test(path)) {
        op.security = [{ bearerAuth: [] }];
        replies[401] = ref("Unauthorized");
      } else {
        replies[401] ??= ref("InvalidCredentials");
        if ("description" in replies[401]) replies[401] = { ...replies[401], description: replies[401].description + ". " + credentials };
      }
      replies[503] ??= ref("TenancyUnavailable");

      const buffered = method !== "get" && !takesFile(method.toUpperCase(), path);
      const json = op.requestBody && "content" in op.requestBody && "application/json" in op.requestBody.content;
      if (buffered) {
        replies[408] ??= ref("BodyTimeout");
        replies[413] ??= ref("BodyTooLarge");
        if ("description" in replies[503]) replies[503] = { ...replies[503], description: replies[503].description + ". " + busy };
      }
      if (json) replies[415] ??= ref("UnsupportedMediaType");

      const bad = replies[400];
      if (!bad || "$ref" in bad) {
        replies[400] = ref(json ? "BadJsonRequest" : buffered ? "BadWriteRequest" : "BadRequest");
      } else {
        const reasons = [bad.description.replace(/\.?$/, ".")];
        if (!bad.description.includes("invalid_request")) reasons.push(invalid);
        else reasons.push("Invalid parameters also return `invalid_request`.");
        if (json && !bad.description.includes("invalid_json")) reasons.push(malformed);
        if (buffered) reasons.push(incomplete);
        replies[400] = { ...bad, description: reasons.join(" ") };
      }
    }
  }
}
