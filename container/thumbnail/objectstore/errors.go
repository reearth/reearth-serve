package objectstore

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
)

// CleanError reduces an S3 client error to what may be logged. The client's own
// text carries the object key, the endpoint and the store's error document.
func CleanError(err error) error {
	if err == nil {
		return nil
	}
	var response interface{ HTTPStatusCode() int }
	if errors.As(err, &response) {
		return answered(response.HTTPStatusCode())
	}
	var transport *url.Error
	if errors.As(err, &transport) {
		return transport.Err
	}
	return errors.New("the object store request failed")
}

func answered(status int) error {
	if status == http.StatusNotFound {
		return ErrNotFound
	}
	return fmt.Errorf("the object store answered %d", status)
}
