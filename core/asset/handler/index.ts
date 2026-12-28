import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { registerCreateUploadSessionRoute, registerCreateVersionUploadSessionRoute } from "./create-upload-session";
import { registerCompleteUploadSessionRoute } from "./complete-upload-session";
import { registerCancelUploadSessionRoute } from "./cancel-upload-session";
import { registerUploadRoute } from "./upload";
import { registerListFilesRoute } from "./list-files";
import { registerListRoute } from "./list";
import { registerGetRoute } from "./get";
import { registerExtractRoute } from "./extract";
import { registerDeleteRoute } from "./delete";
import { registerUploadVersionRoute } from "./upload-version";
import { registerUpdateAssetRoute } from "./update-asset";
import { registerListVersionsRoute } from "./list-versions";
import { registerGetVersionRoute } from "./get-version";
import { registerUpdateVersionRoute } from "./update-version";
import { registerDeleteVersionRoute } from "./delete-version";
import { registerSetActiveVersionRoute } from "./set-active-version";
import { registerSignedUrlsRoute } from "./signed-urls";
import { registerThumbnailRoutes } from "../../thumbnail/routes";
import { registerAssetHostRoutes } from "../../site/handler";

export const assetRoutes = new Hono<AppEnv>();

// Upload session routes (must come before /:id patterns)
registerCreateUploadSessionRoute(assetRoutes);
registerCompleteUploadSessionRoute(assetRoutes);
registerCancelUploadSessionRoute(assetRoutes);

// Asset list and create (POST /, GET /)
registerUploadRoute(assetRoutes);
registerListRoute(assetRoutes);

// Version sub-routes (must come before /:id GET/PATCH/DELETE)
registerListVersionsRoute(assetRoutes);
registerGetVersionRoute(assetRoutes);
registerUpdateVersionRoute(assetRoutes);
registerDeleteVersionRoute(assetRoutes);
registerSetActiveVersionRoute(assetRoutes);

// Site hosts (ADR-013 B2/B3/B6) — before /:id GET/DELETE for the same reason
// the version routes are.
registerAssetHostRoutes(assetRoutes);

// Asset-level routes
registerListFilesRoute(assetRoutes);
registerExtractRoute(assetRoutes);
registerSignedUrlsRoute(assetRoutes);
registerThumbnailRoutes(assetRoutes);
registerUploadVersionRoute(assetRoutes);
registerCreateVersionUploadSessionRoute(assetRoutes);
registerUpdateAssetRoute(assetRoutes);
registerGetRoute(assetRoutes);
registerDeleteRoute(assetRoutes);
