package main

import "testing"

func TestParseOneShot(t *testing.T) {
	got, err := parseOneShot(`{"assetId":"a1","versionId":"v1","sourceKey":"assets/a1/v/v1/photo.jpg","contentType":"image/jpeg"}`)
	want := generateRequest{AssetID: "a1", VersionID: "v1", SourceKey: "assets/a1/v/v1/photo.jpg", ContentType: "image/jpeg"}
	if err != nil || got != want {
		t.Fatalf("got %+v, %v", got, err)
	}
	for _, raw := range []string{"not json", `{}`, `{"assetId":"a1"}`, `{"sourceKey":"assets/a1/photo.jpg"}`} {
		if _, err := parseOneShot(raw); err == nil {
			t.Errorf("%q was accepted", raw)
		}
		if status := runOnce(raw); status == 0 {
			t.Errorf("%q ended with status 0", raw)
		}
	}
}
