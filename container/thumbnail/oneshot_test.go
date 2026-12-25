package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestParseOneShot(t *testing.T) {
	got, err := parseOneShot(`{"assetId":"a1","versionId":"v1","sourceKey":"assets/a1/v/v1/photo.jpg","contentType":"image/jpeg"}`)
	want := generateRequest{AssetID: "a1", VersionID: "v1", SourceKey: "assets/a1/v/v1/photo.jpg", ContentType: "image/jpeg"}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, %v", got, err)
	}
	for _, raw := range []string{"not json", `{}`, `{"assetId":"a1"}`, `{"sourceKey":"assets/a1/photo.jpg"}`, `{"assetId":"a/1","sourceKey":"assets/a1/photo.jpg"}`} {
		if _, err := parseOneShot(raw); err == nil {
			t.Errorf("%q was accepted", raw)
		}
		if status := runOnce(raw); status != 1 {
			t.Errorf("%q ended with status %d", raw, status)
		}
	}
}

func TestRunOnceTellsARefusalFromAFailure(t *testing.T) {
	raw, err := json.Marshal(keyedRequest())
	if err != nil {
		t.Fatal(err)
	}
	image := newStore(t, pngImage(t, 200, 100))
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer broken.Close()

	for _, run := range []struct {
		name, endpoint string
		want           int
	}{
		{"an image", image.URL, 0},
		{"another file", newStore(t, []byte("%PDF-1.4")).URL, statusRefused},
		{"a store that refuses", broken.URL, 1},
	} {
		setKeys(t, run.endpoint)
		if got := runOnce(string(raw)); got != run.want {
			t.Errorf("%s: status %d, want %d", run.name, got, run.want)
		}
	}
	if len(image.puts) != 2 {
		t.Errorf("wrote %d thumbnails, want 2", len(image.puts))
	}
}
