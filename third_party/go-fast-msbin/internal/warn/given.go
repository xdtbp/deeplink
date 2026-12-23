package warn

import "github.com/go-fast-docs/go-fast-core/clean"

// Less is n less m. What cleaning counted is counted for text that is
// given: a reader that counts text as it reads it takes back, with Less,
// the counts of what a limit then leaves out.
func Less(n, m clean.Counts) clean.Counts {
	return clean.Counts{Removed: n.Removed - m.Removed, Mapped: n.Mapped - m.Mapped, Replaced: n.Replaced - m.Replaced}
}

// CleanedTo is what cleaning counted in the part of raw that gave the
// first n bytes of its cleaned text: for a text given as several blocks
// of which a limit leaves the last ones out.
func CleanedTo(raw string, flags clean.Flags, n int) clean.Counts {
	_, counts, _ := CleanBounded([]byte(raw), flags, n)
	return counts
}
