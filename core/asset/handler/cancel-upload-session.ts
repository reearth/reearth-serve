import type { Hono } from "hono";
import { describeRoute, validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { endUpload, isVersionUploadSession, openUpload } from "../usecase";
import { idParamSchema } from "../../../shared/openapi";
import { jsonError } from "../../openapi";
import { authorizeAssetUpload, authorizeVersionUpload } from "./upload-access";

export function registerCancelUploadSessionRoute(app: Hono<AppEnv>) {
  app.delete("/uploads/:id",
    describeRoute({
      tags: ["Assets"],
      summary: "Cancel upload session",
      description: "End an upload that will not be completed, for a new asset or a new version. Whoever may complete the upload may cancel it. Under a storage quota, an upload in parts gives its room back at once. An upload of a single file keeps its room until an hour after its URL expires, about two hours after its start, because the URL cannot be withdrawn. After a 204, the upload cannot be completed. When it was completed already, its asset or version stays.",
      responses: {
        204: { description: "Upload cancelled" },
        404: jsonError("Upload session not found, or the caller may not complete it"),
        503: jsonError("The object store did not confirm that it ended the upload. Cancel it again later; otherwise it ends by itself after its URLs expire"),
      },
    }),
    zValidator("param", idParamSchema),
    async (c) => {
      const sessions = c.get("uploadSessions");
      const session = await sessions.find(c.req.valid("param").id);
      const access = session && await (isVersionUploadSession(session) ? authorizeVersionUpload(c, session) : authorizeAssetUpload(c, session));
      if (!access) return c.json({ error: "Upload session not found" }, 404);
      const ended = await endUpload({
        sessions, blobRefs: c.get("blobRefs"), storage: c.get("storage"), presignedUrls: c.get("presignedUrls"),
      }, openUpload(session));
      return ended ? c.body(null, 204) : c.json({ error: "The object store did not confirm that it ended the upload. Try again later." }, 503);
    },
  );
}
