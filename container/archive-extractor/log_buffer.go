package main

import (
	"fmt"
	"sync"
)

// logPartBytes is how much of each end of the log is kept.
const logPartBytes = 1 << 20

// logBuffer is a thread-safe buffer that captures log output for writing to
// R2. It keeps the first and the last logPartBytes.
type logBuffer struct {
	mu   sync.Mutex
	head []byte
	// tail holds up to twice logPartBytes, so that a write rarely moves it.
	tail    []byte
	dropped int64
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(p)
	fits := min(n, logPartBytes-len(b.head))
	b.head = append(b.head, p[:fits]...)
	p = p[fits:]
	if excess := len(p) - logPartBytes; excess > 0 {
		b.dropped += int64(len(b.tail) + excess)
		b.tail = b.tail[:0]
		p = p[excess:]
	}
	if len(b.tail)+len(p) > 2*logPartBytes {
		b.trimTail()
	}
	b.tail = append(b.tail, p...)
	return n, nil
}

func (b *logBuffer) trimTail() {
	if excess := len(b.tail) - logPartBytes; excess > 0 {
		b.dropped += int64(excess)
		b.tail = b.tail[:copy(b.tail, b.tail[excess:])]
	}
}

func (b *logBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.trimTail()
	if b.dropped == 0 {
		return string(b.head) + string(b.tail)
	}
	return fmt.Sprintf("%s\n[... %d bytes dropped ...]\n%s", b.head, b.dropped, b.tail)
}
