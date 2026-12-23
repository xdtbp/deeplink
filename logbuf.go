package main

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
)

const nativeLogCapacity = 2000

var nativeLogState = struct {
	mu    sync.Mutex
	lines []string
}{}

var (
	nativeLogEmailRe  = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
	nativeLogBearerRe = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+\S{6,}`)
	nativeLogKeyRe    = regexp.MustCompile(`\b(sk|pk|ak|rk)-[A-Za-z0-9_\-]{6,}`)
)

func sanitizeNativeLog(text string) string {
	text = nativeLogKeyRe.ReplaceAllString(text, "***")
	text = nativeLogBearerRe.ReplaceAllString(text, "$1 ***")
	text = nativeLogEmailRe.ReplaceAllString(text, "***@***")
	text = strings.ReplaceAll(text, "\r", " ")
	text = strings.ReplaceAll(text, "\n", " ")
	if len([]rune(text)) > 800 {
		text = string([]rune(text)[:800]) + "…"
	}
	return text
}

func nativeLogf(tag, format string, args ...any) {
	msg := sanitizeNativeLog(fmt.Sprintf(format, args...))
	line := fmt.Sprintf("%s [%s] %s", time.Now().Format("01-02 15:04:05.000"), tag, msg)
	nativeLogState.mu.Lock()
	if len(nativeLogState.lines) >= nativeLogCapacity {
		copy(nativeLogState.lines, nativeLogState.lines[len(nativeLogState.lines)-nativeLogCapacity/2:])
		nativeLogState.lines = nativeLogState.lines[:nativeLogCapacity/2]
	}
	nativeLogState.lines = append(nativeLogState.lines, line)
	nativeLogState.mu.Unlock()
}

func nativeLogDump() string {
	nativeLogState.mu.Lock()
	defer nativeLogState.mu.Unlock()
	if len(nativeLogState.lines) == 0 {
		return ""
	}
	return strings.Join(nativeLogState.lines, "\n")
}
