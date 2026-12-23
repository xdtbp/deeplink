package gofastmsbin

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/cfb"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/envelope"
	"github.com/go-fast-docs/go-fast-msbin/internal/detect"
)

// Defaults for the limits of gofastcore.Options.Limits, used where a limit
// is zero. A negative limit means no limit.
const (
	// DefaultMaxInputBytes bounds the size of the file.
	DefaultMaxInputBytes = 1 << 30
	// DefaultMaxDecodedBytes bounds the bytes the file is expanded to
	// beyond its own size, over the document and the files embedded in
	// it: macro code and pictures the file keeps compressed, and embedded
	// files written out to be read.
	DefaultMaxDecodedBytes = 2 << 30
	// DefaultMaxCells bounds the cells kept from a workbook, over all its
	// sheets. Each cell kept costs memory in the result whatever the size
	// of the file, so this is what bounds the memory a workbook can ask
	// for.
	DefaultMaxCells = 20_000_000
)

// This library has no warning codes of its own: every warning has one of
// the codes all go-fast libraries share, which are in gofastcore. Besides
// the ones about parts, limits and embedded documents it raises:
//
//	input.active_content             the file contains a VBA project,
//	                                 macro sheets, an action that runs
//	                                 a program, or a DDE field
//	input.external_reference         an embedded object or a picture is
//	                                 a link to a file outside the
//	                                 document, a workbook refers to
//	                                 another, or a field of a Word
//	                                 document brings in a file
//	input.repaired                   the compound file or a stream of it
//	                                 is damaged, and was read as far as it
//	                                 could be; a Word document's character
//	                                 locations run past the last position
//	                                 a file can state, and end there; a
//	                                 workbook's cell is written by more
//	                                 than one record, of which the first
//	                                 that shows text is read
//	input.stream_damaged             a stream other than the main one (the
//	                                 properties, a VBA project, an
//	                                 embedded object) could not be read to
//	                                 its end; what was read is used
//	input.unread_content             content of a kind that is not read
//	input.decrypted                  the file was encrypted and has been
//	                                 decrypted (Metadata.Encrypted is
//	                                 set); the message names the scheme
//	                                 and which password opened it
//	text.unmapped_glyphs             characters Unicode or the code page
//	                                 has nothing for
//	text.control_characters_removed  control characters with no meaning
//	                                 as text were removed
//	text.c1_read_as_windows_1252     code points from U+0080 to U+009F
//	                                 were read as the windows-1252
//	                                 characters of their values (U+0085
//	                                 as the ellipsis), those with none
//	                                 replaced by U+FFFD
//	text.numbering_format_unknown    label numbers of list items or of
//	                                 notes were written in decimal, as
//	                                 their numbering format is not known
//	text.tracked_changes             a Word document has tracked changes
//	structure.heading_level_clamped  headings deeper than six levels
//	table.region_split               areas of a sheet too thinly filled
//	                                 to be tables are given as cells

// Extractor extracts Word, Excel and PowerPoint files in the binary
// formats of Office 97 to 2003. The zero value is ready to use and safe
// for concurrent use. Its fields are the settings only this library has;
// everything else is in gofastcore.Options.
type Extractor struct {
	// MaxCells bounds the cells kept from a workbook, over all its
	// sheets. A sheet that reaches it is cut off there, with a
	// limit.exceeded warning. Zero means DefaultMaxCells; negative means
	// no limit.
	MaxCells int64
}

var _ gofastcore.Extractor = (*Extractor)(nil)

// Formats lists the formats this library extracts, as they appear in
// gofastcore.Source.Format.
func (e *Extractor) Formats() []string { return []string{detect.Doc, detect.Xls, detect.Ppt} }

// Extract reads a file with default settings. It is
// (&Extractor{}).Extract.
func Extract(ctx context.Context, r io.ReaderAt, size int64, opts *gofastcore.Options) (*gofastcore.Document, error) {
	return (&Extractor{}).Extract(ctx, r, size, opts)
}

// ExtractFile opens the named file and extracts it with default settings.
func ExtractFile(ctx context.Context, path string, opts *gofastcore.Options) (*gofastcore.Document, error) {
	return (&Extractor{}).ExtractFile(ctx, path, opts)
}

// ExtractFile opens the named file and extracts it. The file's base name
// is recorded as the source name unless opts.Name is set.
func (e *Extractor) ExtractFile(ctx context.Context, path string, opts *gofastcore.Options) (*gofastcore.Document, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f, err := e.openFile(ctx, path, opts)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.Document(ctx)
}

// Extract reads size bytes from r and returns the document.
//
// The format is decided from the file itself, never from a name: a Word
// document, a workbook or a presentation of the binary formats.
//
// An encrypted file is opened with Options.Password; a workbook
// encrypted with the password Excel uses when none was set is opened
// without one. The document then has Metadata.Encrypted set and the
// warning input.decrypted.
//
// An error wraps one of the gofastcore errors:
//
//   - ErrLimitExceeded: the input is larger than Limits.MaxInputBytes, or
//     its compound file has more entries than are read.
//   - ErrMalformed: a compound file too damaged to say what it holds, or
//     input that cannot be read.
//   - ErrUnsupported: a file that is none of the three formats; one of a
//     generation that is not read (Excel 2 to 4, Word 2, PowerPoint 95
//     and older); a file encrypted in a way that is not read.
//   - ErrPasswordRequired, ErrWrongPassword: the file is encrypted, and
//     no password was given, or the one given does not open it.
//   - ErrNoPartsSelected: Options.Parts selects none of the document's
//     parts.
//
// When Extract fails because r could not be read, errors.Is finds both
// ErrMalformed and r's own error; when ctx is done, the error is the
// context's.
//
// It is OpenReaderAt followed by Document.
func (e *Extractor) Extract(ctx context.Context, r io.ReaderAt, size int64, opts *gofastcore.Options) (*gofastcore.Document, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f, err := e.open(ctx, r, size, opts)
	if err != nil {
		return nil, err
	}
	return f.Document(ctx)
}

// Detect reports which of the three formats r is, as Extractor.Formats
// names them: "doc", "xls" or "ppt". It gives "" for input that is not a
// compound file, for a compound file that is none of the three (an
// Outlook message, an object another program stored), and for one whose
// directory cannot be read.
//
// It decides as Extract does, from the names of the streams in the
// compound file's root storage, and reads the file's header and
// directory only, never the content of a stream. So it names the format
// of every compound file Extract takes for one of the three, among them
// those Extract then refuses: a generation that is not read, an
// encryption that is not read, a file damaged outside its directory. A
// file of an old generation that is no compound file (Excel 2 to 4,
// Word 2) gives "".
//
// It is for a program that reads several kinds of compound file and has
// to choose a library for one.
func Detect(r io.ReaderAt, size int64) string {
	f, err := cfb.OpenDirectory(r, size)
	if err != nil {
		return ""
	}
	format, _ := detect.Named(f)
	return format
}

// identify opens the compound file and says what it is. For a file that
// is not a compound file it returns no file, and what the file is
// instead. The error is one of the shared errors, wrapped.
func identify(r io.ReaderAt, size int64) (*cfb.File, detect.Info, error) {
	start := make([]byte, min(size, 512))
	if n, err := r.ReadAt(start, 0); err != nil && err != io.EOF {
		return nil, detect.Info{}, fmt.Errorf("gofastmsbin: reading the input: %w: %w", err, gofastcore.ErrMalformed)
	} else {
		start = start[:n]
	}
	f, err := cfb.Open(r, size)
	switch {
	case errors.Is(err, cfb.ErrNotCompound):
		if bytes.HasPrefix(start, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}) {
			return nil, detect.Info{}, fmt.Errorf("gofastmsbin: a compound file cut off inside its header (%d bytes): %w", size, gofastcore.ErrMalformed)
		}
		return nil, detect.Bare(start), nil
	case errors.Is(err, cfb.ErrLimit):
		return nil, detect.Info{}, fmt.Errorf("gofastmsbin: %s: %w", clean.Label(err.Error()), gofastcore.ErrLimitExceeded)
	case err != nil:
		return nil, detect.Info{}, fmt.Errorf("gofastmsbin: a compound file that cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
	}
	return f, detect.Compound(f), nil
}

// refusal is the error for a file that is not read, saying what it is.
func refusal(in detect.Info) error {
	what := "the file is not a compound file, and so none of the binary Office formats (.doc, .xls, .ppt)"
	switch {
	case in.Format != "" && in.Read && in.Encryption != "":
		what = in.Version + " file, encrypted in a way the file does not state: not read"
	case in.Format != "" && in.Version != "":
		what = in.Version + " file: this generation of the format is not read"
	case in.Format != "":
		what = "a ." + in.Format + " file of a generation the file does not state: not read"
	case in.Envelope != envelope.None:
		// The words are go-fast-core's, the same in go-fast-ooxml and
		// go-fast-pdf: the package may be an XPS document as well as an
		// Office Open XML one.
		what = envelope.Message(in.Envelope, "package")
	case in.Other != "":
		what = "the file is " + in.Other + ", not one of the binary Office formats (.doc, .xls, .ppt)"
	}
	return fmt.Errorf("gofastmsbin: %s: %w", what, gofastcore.ErrUnsupported)
}
