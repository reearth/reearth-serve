package source

// MaxJPEGScans bounds the scans of one JPEG. The decoder goes over the whole
// image once per scan, and a small file can hold thousands of them. Encoders
// write about ten.
const MaxJPEGScans = 100

// tooManyScans walks the markers the way libjpeg does: it skips what a segment
// holds, stuffed bytes, restart markers and stray bytes, and stops at the end
// of the image. libjpeg passes over the reserved markers below SOF0 without
// reading a length when it looks for a lost restart marker, so they have none
// here either.
func tooManyScans(jpeg []byte) bool {
	const (
		sof0 = 0xc0
		rst0 = 0xd0
		soi  = 0xd8
		eoi  = 0xd9
		sos  = 0xda
	)
	scans := 0
	for i := 0; i+1 < len(jpeg); {
		if jpeg[i] != 0xff || jpeg[i+1] == 0xff {
			i++
			continue
		}
		marker := jpeg[i+1]
		i += 2
		switch {
		case marker < sof0, marker >= rst0 && marker <= soi:
			continue
		case marker == eoi:
			return false
		case marker == sos:
			scans++
			if scans > MaxJPEGScans {
				return true
			}
		}
		if i+1 >= len(jpeg) {
			return false
		}
		i += int(jpeg[i])<<8 | int(jpeg[i+1])
	}
	return false
}
