import type { SqlClient } from "../../core/sql/port";
import { ORIGINAL_GONE } from "./original-versions";
import type { ThumbnailMarker, ThumbnailRows, ThumbnailTarget } from "../../core/thumbnail/port";

const SET_MARKER = "SET meta = json_set(COALESCE(meta, '{}'), '$.thumbnails', json(?1))";

export class SqlThumbnailRows implements ThumbnailRows {
  constructor(private db: SqlClient) {}

  async record({ assetId, versionId }: ThumbnailTarget, marker: ThumbnailMarker): Promise<boolean> {
    const value = JSON.stringify(marker);
    const { rowsAffected } = versionId
      ? await this.db.execute(`UPDATE asset_versions ${SET_MARKER} WHERE id = ?2 AND asset_id = ?3`, [value, versionId, assetId])
      : await this.db.execute(`UPDATE assets AS a ${SET_MARKER} WHERE id = ?2 AND NOT ${ORIGINAL_GONE}`, [value, assetId]);
    return rowsAffected > 0;
  }
}
