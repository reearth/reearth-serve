package main

import (
	"fmt"
	"unicode/utf8"
)

// maxErrorTextBytes bounds a path or a message that comes from an archive.
const maxErrorTextBytes = 1 << 10

// cutText shortens s to at most maxErrorTextBytes. It cuts the middle, because
// a message names the path first and the reason last.
func cutText(s string) string {
	if len(s) <= maxErrorTextBytes {
		return s
	}
	const keep = maxErrorTextBytes/2 - 32 // leaves room for the mark
	head, tail := runeStart(s, keep), runeStart(s, len(s)-keep)
	return fmt.Sprintf("%s[... %d bytes cut ...]%s", s[:head], tail-head, s[tail:])
}

// runeStart returns the start of the rune that holds byte i.
func runeStart(s string, i int) int {
	for back := range utf8.UTFMax {
		if utf8.RuneStart(s[i-back]) {
			return i - back
		}
	}
	return i
}
