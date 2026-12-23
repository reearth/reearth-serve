package main

import "errors"

// ExtractionLimits caps what one archive may expand to.
type ExtractionLimits struct {
	MaxEntries    int   // entries listed, directories included
	MaxTotalBytes int64 // sum of what each entry may write
	MaxRatio      int64 // bytes written per archive byte
}

var errArchiveLimit = errors.New("archive exceeds extraction limits")
