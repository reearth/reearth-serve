## What breaks

`description` is no longer in asset answers.

## What clients must do

Nothing. This is a trial of the check and is never merged.

## Findings

```text
[response-optional-property-removed] GET /api/v1/assets removed the optional property `assets/items/description` from the response with the `200` status
[response-optional-property-removed] POST /api/v1/assets removed the optional property `asset/description` from the response with the `201` status
[response-optional-property-removed] POST /api/v1/assets/uploads/{id}/complete removed the optional property `anyOf[#/components/schemas/AssetUploadResponse]/asset/description` from the response with the `201` status
[response-optional-property-removed] GET /api/v1/assets/{id} removed the optional property `asset/description` from the response with the `200` status
[response-optional-property-removed] PATCH /api/v1/assets/{id} removed the optional property `asset/description` from the response with the `200` status
[response-optional-property-removed] PUT /api/v1/assets/{id}/active-version removed the optional property `asset/description` from the response with the `200` status
```
