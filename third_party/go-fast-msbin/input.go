package gofastmsbin

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"github.com/go-fast-docs/go-fast-core"
)

// input is the caller's reader. It keeps the first error a read gave,
// other than io.EOF, for the packages that read the container take a read
// that fails for damage to the file, and say the reader's error in their
// message only.
type input struct {
	r   io.ReaderAt
	mu  sync.Mutex
	err error
}

func (in *input) ReadAt(p []byte, off int64) (int, error) {
	n, err := in.r.ReadAt(p, off)
	if err != nil && err != io.EOF {
		in.mu.Lock()
		if in.err == nil {
			in.err = err
		}
		in.mu.Unlock()
	}
	return n, err
}

// failed returns the first error a read gave, other than io.EOF.
func (in *input) failed() error {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.err
}

// explain returns err, the error the input is refused with, so that
// errors.Is finds both gofastcore.ErrMalformed and the reader's error
// where a read failed. The message stays err's where it has the reader's
// error; one that says the file is damaged, or of a kind not read, was
// decided without what could not be read. A context that is done is its
// own error, and a limit or a password asked for stays what it is.
func (in *input) explain(ctx context.Context, err error) error {
	read := in.failed()
	switch {
	case err == nil || read == nil:
		return err
	case ctx.Err() != nil:
		return ctx.Err()
	case errors.Is(err, gofastcore.ErrMalformed) && strings.Contains(err.Error(), read.Error()):
		return readError{err, read}
	case errors.Is(err, gofastcore.ErrMalformed), errors.Is(err, gofastcore.ErrUnsupported), errors.Is(err, read):
		return fmt.Errorf("gofastmsbin: reading the input: %w: %w", read, gofastcore.ErrMalformed)
	}
	return err
}

// readError is an error and the error of the caller's reader that led to
// it; its message is the first's.
type readError struct{ err, read error }

func (e readError) Error() string   { return e.err.Error() }
func (e readError) Unwrap() []error { return []error{e.err, e.read} }
