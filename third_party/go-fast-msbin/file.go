package gofastmsbin

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"io"
	"iter"
	"os"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/cfb"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/picture"
	"github.com/go-fast-docs/go-fast-msbin/internal/detect"
	"github.com/go-fast-docs/go-fast-msbin/internal/doc"
	"github.com/go-fast-docs/go-fast-msbin/internal/embed"
	"github.com/go-fast-docs/go-fast-msbin/internal/mtef"
	"github.com/go-fast-docs/go-fast-msbin/internal/oleps"
	"github.com/go-fast-docs/go-fast-msbin/internal/ppt"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
	"github.com/go-fast-docs/go-fast-msbin/internal/xls"
)

// File is a Word, Excel or PowerPoint file opened for reading a part at a
// time: a Word document's one body, a workbook's sheets, a presentation's
// slides. Opening a file identifies it and reads its properties and what
// its parts share; the parts are read when they are asked for, so a
// caller that handles one part and lets it go holds little at a time
// however large the file is.
//
// The parts are the same as those in the document that Extract returns,
// each complete: its warnings are on it, and what the file declares about
// the display of its text is set (Part.Finish has been called).
//
// A File is safe for concurrent use. A limit of Options.Limits counts
// over one pass: one call of Document, Part or Children, or one run
// through Parts. Passes that run at the same time share it.
type File struct {
	e           Extractor
	opts        gofastcore.Options
	r           *input
	size        int64
	closer      io.Closer
	cf          *cfb.File
	info        detect.Info
	source      gofastcore.Source
	meta        gofastcore.Metadata
	metaFrom    int                  // the warnings of the properties, among those of opening: from here
	metaTo      int                  // to here
	opened      []gofastcore.Warning // warnings about the document known when it was opened
	projects    [][]string           // the storages that hold a VBA project
	vba         int                  // VBA projects, said as active content
	modules     int                  // a workbook's module sheets whose VBA project is not found
	controls    int                  // ActiveX controls of a Word document (its objects) or a presentation (its list of objects)
	metaDamaged []string             // the property streams that could not be read to their end
	wordCharts  map[string]bool      // the objects of a Word document read as charts, by their storages' names
	custom      []customProp         // the properties the author or a program defined
	objects     []embed.Object       // the embedded objects
	wordData    []byte               // a Word document's data stream, where it had to be decrypted
	deck        []byte               // a presentation's stream of records
	pictures    []byte               // and its stream of pictures
	drawings    unit.Stream          // or that stream itself, where pictures are not asked for: the text drawn in them is
	currentEdit uint32               // where the presentation's last edit is
	deckStream  string               // the path of its stream of records in the compound file
	bookName    string               // the path of a workbook's stream in the compound file: Workbook, or Book
	customPath  string               // the path of the stream the custom properties are in, escaped
	book        []byte               // a workbook's stream of records
	bookStream  unit.Stream          // or the stream itself, where it is read a sheet at a time
	word        []byte               // a Word document's main stream
	wordTable   []byte               // and its table stream
	parts       int
	stored      int // the index of the stored part, or -1
	noun        string

	mu      sync.Mutex
	sess    *session            // the reading in use
	clean   bool                // no limit has cut it short, so it can be used again
	tallies map[int]*unit.Tally // what the parts read so far found out, by index
	handed  *unit.Tally         // what handing on the embedded files found out
	took    int64               // the text the latest reading of parts took, which their embedded files cannot have
}

// session is one reading of the file by the reader of its format.
type session struct {
	src unit.Source
}

// weight returns what the part with the given index weighs for the reading
// of several at a time, the bytes of its records, 0 where the reader of the
// format gives none. It is the same in every reading of a file.
func (s *session) weight(index int) int64 {
	if w, ok := s.src.(interface{ Weight(index int) int64 }); ok {
		return w.Weight(index)
	}
	return 0
}

// Open opens the named file with default settings. It is
// (&Extractor{}).Open.
func Open(path string, opts *gofastcore.Options) (*File, error) {
	return (&Extractor{}).Open(path, opts)
}

// OpenBytes opens a file held in memory with default settings.
func OpenBytes(data []byte, opts *gofastcore.Options) (*File, error) {
	return (&Extractor{}).OpenBytes(data, opts)
}

// OpenReaderAt opens a file of the given size read through r, with
// default settings.
func OpenReaderAt(r io.ReaderAt, size int64, opts *gofastcore.Options) (*File, error) {
	return (&Extractor{}).OpenReaderAt(r, size, opts)
}

// Open opens the named file. The file's base name is recorded as the
// source name unless opts.Name is set. Close the File when done with it.
func (e *Extractor) Open(path string, opts *gofastcore.Options) (*File, error) {
	return e.openFile(context.Background(), path, opts)
}

func (e *Extractor) openFile(ctx context.Context, path string, opts *gofastcore.Options) (*File, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	var o gofastcore.Options
	if opts != nil {
		o = *opts
	}
	if o.Name == "" {
		o.Name = info.Name()
	}
	f, err := e.open(ctx, file, info.Size(), &o)
	if err != nil {
		file.Close()
		return nil, err
	}
	f.closer = file
	return f, nil
}

// OpenBytes opens a file held in memory. The bytes must not change while
// the File is in use.
func (e *Extractor) OpenBytes(data []byte, opts *gofastcore.Options) (*File, error) {
	return e.OpenReaderAt(bytes.NewReader(data), int64(len(data)), opts)
}

// OpenReaderAt opens a file of the given size read through r, which must
// stay readable until the File is closed. The errors are those of
// Extract.
func (e *Extractor) OpenReaderAt(r io.ReaderAt, size int64, opts *gofastcore.Options) (*File, error) {
	return e.open(context.Background(), r, size, opts)
}

func (e *Extractor) open(ctx context.Context, r io.ReaderAt, size int64, opts *gofastcore.Options) (*File, error) {
	if r == nil {
		return nil, fmt.Errorf("gofastmsbin: no input to read: %w", gofastcore.ErrMalformed)
	}
	in := &input{r: r}
	f, err := e.openInput(ctx, in, size, opts)
	return f, in.explain(ctx, err)
}

// openInput is open, of an input there is.
func (e *Extractor) openInput(ctx context.Context, r *input, size int64, opts *gofastcore.Options) (*File, error) {
	f := &File{r: r, size: size, tallies: map[int]*unit.Tally{}}
	if e != nil {
		f.e = *e
	}
	if opts != nil {
		f.opts = *opts
	}
	if limit := gofastcore.ResolveLimit(f.opts.Limits.MaxInputBytes, DefaultMaxInputBytes); size > limit {
		return nil, fmt.Errorf("gofastmsbin: input of %d bytes is over the limit of %d: %w", size, limit, gofastcore.ErrLimitExceeded)
	}
	cf, info, err := identify(r, size)
	if err != nil {
		return nil, err
	}
	if cf == nil || !info.Read || info.Encryption == "encrypted" {
		return nil, refusal(info)
	}
	f.cf, f.info = cf, info
	f.source = gofastcore.Source{Format: info.Format, MIME: detect.MIME(info.Format), Name: f.opts.Name, Size: size}
	warn := func(severity gofastcore.Severity, code, message string) {
		f.opened = append(f.opened, gofastcore.Warning{Code: code, Severity: severity, Message: message})
	}
	if cf.Damaged != "" {
		warn(gofastcore.SeverityWarning, gofastcore.WarnInputRepaired,
			"the compound file is damaged, and was read as far as it could be: "+clean.Label(cf.Damaged))
	}
	var ws []gofastcore.Warning
	f.meta, ws, f.metaDamaged, f.custom = metadata(f.hasStream, f.stream)
	f.customPath = gofastcore.PathEscape(oleps.DocSummaryStream)
	f.metaFrom = len(f.opened)
	f.opened = append(f.opened, ws...)
	f.metaTo = len(f.opened)
	f.projects = stored.Projects(cf)
	// A VBA project is said with the document's other active content
	// (vba), in one input.active_content.
	f.vba = len(f.projects)
	var past int64
	f.objects, past = embed.Find(cf)
	if past > 0 {
		warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, warnCap(past))
	}
	if err := f.load(); err != nil {
		return nil, err
	}
	sess, err := f.reader()
	if err != nil {
		return nil, err
	}
	f.sess, f.clean = sess, !sess.src.Limited()
	if deck, ok := sess.src.(*ppt.Deck); ok {
		if deck.Macros() && len(f.projects) == 0 {
			f.vba = 1
		}
		f.controls = deck.Controls()
	}
	if f.info.Format == detect.Doc {
		// A Word document's ActiveX controls are its objects whose
		// ObjInfo says so, whether or not a CONTROL field shows them.
		f.controls = embed.Controls(cf, f.objects)
	}
	if book, ok := sess.src.(*xls.Book); ok && len(f.projects) == 0 {
		// Modules listed among the sheets with no VBA project found that
		// holds their code: macros, and code that is not read.
		f.modules = book.Modules()
	}
	f.parts, f.noun = sess.src.Len(), sess.src.Noun()
	f.stored = sess.src.Stored()
	return f, nil
}

// hasStored reports whether the file has what goes in a stored part of
// its own: properties defined by the author or a program, or a VBA
// project.
func (f *File) hasStored() bool { return len(f.custom) > 0 || len(f.projects) > 0 }

// readStored reads into the stored part what the file as a whole stores:
// the properties the author or a program defined (custom_property, with
// the name, as every library gives them), then the VBA projects.
func (f *File) readStored(ctx context.Context, part *stored.Part) {
	// A property's location is the stream that holds it, as go-fast-ooxml
	// gives a custom property the part docProps/custom.xml: the stream
	// "\x05DocumentSummaryInformation", whose name holds a control
	// character and is written as gofastcore.PathEscape writes it
	// ("%05DocumentSummaryInformation"; gofastcore.PathUnescape gives the
	// name back). In a file encrypted with its properties, they are in
	// the stream EncryptedSummary (customPath).
	for _, c := range f.custom {
		if !part.Add(gofastcore.Block{Kind: gofastcore.KindParagraph, Text: c.name + ": " + c.value,
			Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredCustomProperty, gofastcore.AttrName: c.name},
			Loc:   gofastcore.Location{Path: f.customPath}}) {
			return
		}
	}
	stored.Macros(ctx, f.cf, f.projects, part)
}

// fileTally is what the file as a whole holds that is said with what its
// parts give rise to, each shared code once: its VBA project (active
// content), a workbook's module sheets whose project is not found
// (active content, and unread), a Word document's or presentation's
// ActiveX controls (active content), and the property streams that could
// not be read to their end.
func (f *File) fileTally() *unit.Tally {
	t := &unit.Tally{Damaged: f.metaDamaged}
	if f.vba > 0 {
		t.Active = []gofastcore.Active{unit.Count(unit.ActiveVBA, f.vba)}
	}
	if f.modules > 0 {
		t.Active = append(t.Active, unit.Count(unit.ActiveModules, f.modules))
		t.Unread = map[string]int{unit.UnreadModules: f.modules}
	}
	if f.controls > 0 {
		t.Active = append(t.Active, unit.Count(unit.ActiveXControl, f.controls))
	}
	return t
}

// warnCap is the message for the embedded objects past the bound on
// their number.
func warnCap(past int64) string { return warn.CapObjects.Message(past) }

// hasStream reports whether the file has a stream of the name at its
// root.
func (f *File) hasStream(name string) bool { return f.cf.Has(name) && !f.cf.IsStorage(name) }

// stream opens a stream at the root of the file as the readers see it.
func (f *File) stream(name string) (unit.Stream, error) {
	return f.cf.Open(name)
}

// reader opens the reader of the file's format on it. A later reading
// goes through the same steps as the first, so that it meets every limit
// where the first did.
func (f *File) reader() (*session, error) {
	asked := &looks{f: f}
	if f.word != nil && f.info.Version != detect.Word97 {
		cfg := doc.Config{HasStored: f.hasStored(),
			Stored: f.readStored, Stream: "WordDocument"}
		d, err := doc.Open6(f.word, &f.opts, cfg)
		if err != nil {
			return nil, fmt.Errorf("gofastmsbin: the Word document cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		return &session{src: d}, nil
	}
	if f.word != nil {
		data := func() []byte {
			if f.wordData != nil {
				return f.wordData // decrypted
			}
			s, err := f.stream("Data")
			if err != nil {
				return nil
			}
			b, _, _ := unit.ReadAll(s, s.Size())
			return b
		}
		cfg := doc.Config{HasStored: f.hasStored(), Data: data, Equation: f.wordEquation, Chart: f.wordChart, LinkedObject: f.wordLinked(), ObjectChild: f.wordObjectChild, ObjectReads: asked.wordReads,
			Stored: f.readStored}
		// The table stream the document names, read once.
		table := func(name string) []byte {
			if f.wordTable == nil {
				if s, err := f.stream(name); err == nil {
					f.wordTable, _, _ = unit.ReadAll(s, s.Size())
				}
				if f.wordTable == nil {
					f.wordTable = []byte{}
				}
			}
			return f.wordTable
		}
		d, err := doc.OpenStreams(f.word, table, &f.opts, cfg)
		if err != nil {
			return nil, fmt.Errorf("gofastmsbin: the Word document cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		return &session{src: d}, nil
	}
	if f.deck != nil {
		cfg := ppt.Config{Pictures: f.pictures, Drawings: f.drawings, CurrentEdit: f.currentEdit, HasStored: f.hasStored(), Chart: f.graph, Equation: equationOf,
			Stored: f.readStored, Stream: f.deckStream, ObjectReads: f.deckObjectReads}
		for _, o := range f.objects {
			if embed.Hands(f.cf, o) {
				cfg.Children++
			}
		}
		return &session{src: ppt.Open(f.deck, &f.opts, cfg)}, nil
	}
	if f.book != nil || f.bookStream != nil {
		cfg := xls.Config{MaxCells: gofastcore.ResolveLimit(f.e.MaxCells, DefaultMaxCells), HasStored: f.hasStored(),
			Stored: f.readStored, PivotCache: f.pivotCache, Stream: f.bookName, ObjectChild: asked.child, ObjectReads: asked.reads}
		if f.bookStream != nil {
			return &session{src: xls.OpenStream(f.bookStream, f.bookStream.Size(), &f.opts, cfg)}, nil
		}
		return &session{src: xls.Open(f.book, &f.opts, cfg)}, nil
	}
	// Every format that is opened has loaded its stream by now.
	return nil, fmt.Errorf("gofastmsbin: a %s file with no stream to read: %w", f.info.Format, gofastcore.ErrMalformed)
}

// pivotCache returns the stream of a workbook's pivot cache with the
// given number ([MS-XLS] 2.1.7.12): named by its number in four
// hexadecimal digits, in the _SX_DB_CUR storage, or _SX_DB in a workbook
// of Excel 5 or 95. It is nil where there is none. path is the path the
// stream is opened by in the compound file.
func (f *File) pivotCache(id uint16, biff5 bool) (data []byte, path string) {
	storage := "_SX_DB_CUR"
	if biff5 {
		storage = "_SX_DB"
	}
	for _, name := range []string{fmt.Sprintf("%04X", id), fmt.Sprintf("%04x", id)} {
		if !f.cf.Has(storage, name) || f.cf.IsStorage(storage, name) {
			continue
		}
		s, err := f.cf.Open(storage, name)
		if err != nil {
			return nil, ""
		}
		data, _, err := unit.ReadAll(s, s.Size())
		if err != nil {
			return nil, ""
		}
		return data, storage + "/" + name
	}
	return nil, ""
}

// graph reads the compound file of a Microsoft Graph chart, which keeps
// the chart and its datasheet in a workbook stream, into the chart's
// blocks.
func (f *File) graph(ctx context.Context, storage []byte) (blocks []gofastcore.Block, cut, ok bool) {
	cf, err := cfb.Open(bytes.NewReader(storage), int64(len(storage)))
	if err != nil {
		return nil, false, false
	}
	return f.graphIn(ctx, cf)
}

// wordChart reads the Microsoft Graph chart of the object of a Word
// document with the given number, in place, as a slide's is read; one it
// reads is no embedded file (wordCharts).
func (f *File) wordChart(ctx context.Context, id uint32) (blocks []gofastcore.Block, cut, ok bool) {
	blocks, cut, ok = f.graphIn(ctx, f.cf, "ObjectPool", "_"+strconv.FormatUint(uint64(id), 10))
	if ok {
		f.mu.Lock()
		if f.wordCharts == nil {
			f.wordCharts = map[string]bool{}
		}
		f.wordCharts["_"+strconv.FormatUint(uint64(id), 10)] = true
		f.mu.Unlock()
	}
	return blocks, cut, ok
}

// graphIn reads the chart in the storage of a compound file at path (its
// root for none).
func (f *File) graphIn(ctx context.Context, cf *cfb.File, path ...string) (blocks []gofastcore.Block, cut, ok bool) {
	in := func(name string) []string { return append(append([]string(nil), path...), name) }
	stream := in("Workbook")
	s, err := cf.Open(stream...)
	if err != nil {
		stream = in("Book")
		if s, err = cf.Open(stream...); err != nil {
			return nil, false, false
		}
	}
	data, _, err := unit.ReadAll(s, s.Size())
	if err != nil && len(data) == 0 {
		return nil, false, false
	}
	book := xls.Open(data, &f.opts, xls.Config{MaxCells: gofastcore.ResolveLimit(f.e.MaxCells, DefaultMaxCells)})
	if book.Stored() == 0 {
		return nil, false, false // no sheet, only what is stored
	}
	res := book.Read(ctx, 0)
	for _, b := range res.Part.Blocks {
		switch {
		case b.Kind == gofastcore.KindCaption:
			blocks = append(blocks, b)
		case b.Attrs[gofastcore.AttrRole] == gofastcore.RoleChart:
			// Its columns' cells are the chart's own data sheet: in the
			// object's workbook stream, named where the file has a path
			// to it (a Word document's object), none where it has not
			// (a presentation's, a record of its stream).
			if t := b.Table; t != nil && t.ColLocs != nil {
				if len(path) == 0 {
					t.ColLocs = nil
				} else {
					// A name with a control character is written as
					// gofastcore.PathEscape writes it.
					at := gofastcore.PathEscape(strings.Join(stream, "/"))
					if !gofastcore.PathOK(at) {
						// A stream whose name is no path (not valid
						// UTF-8): the columns' cells cannot be placed
						// in it.
						t.ColLocs = nil
					}
					for i := range t.ColLocs {
						if t.ColLocs[i].Range != "" {
							t.ColLocs[i].Path = at
						}
					}
				}
			}
			blocks, ok = append(blocks, b), true
		}
	}
	return blocks, res.Tally.Limited, ok
}

// wordLinked returns a function that reports whether the object of a
// Word document with the given number is a link to a file outside,
// which the embedded objects count.
func (f *File) wordLinked() func(id uint32) bool {
	linked := map[uint32]bool{}
	for _, o := range f.objects {
		if o.Link && len(o.Path) == 2 && o.Path[0] == "ObjectPool" && strings.HasPrefix(o.Path[1], "_") {
			if id, err := strconv.ParseUint(o.Path[1][1:], 10, 32); err == nil {
				linked[uint32(id)] = true
			}
		}
	}
	return func(id uint32) bool { return linked[id] }
}

// wordEquation reads the equation of the object of a Word document with
// the given number: the storage of that number among its objects.
func (f *File) wordEquation(id uint32) (text string, unmapped int, ok bool) {
	return equationIn(f.cf, "ObjectPool", "_"+strconv.FormatUint(uint64(id), 10))
}

// equationOf reads the equation an embedded object holds, a compound
// file given whole, into its linear form.
func equationOf(storage []byte) (text string, unmapped int, ok bool) {
	cf, err := cfb.Open(bytes.NewReader(storage), int64(len(storage)))
	if err != nil {
		return "", 0, false
	}
	return equationIn(cf)
}

// equationIn reads the equation in the storage of a compound file at
// path: the stream the Equation Editor and MathType keep it in.
func equationIn(cf *cfb.File, path ...string) (text string, unmapped int, ok bool) {
	s, err := cf.Open(append(append([]string(nil), path...), mtef.Stream)...)
	if err != nil {
		return "", 0, false
	}
	data, cut, err := unit.ReadAll(s, mtef.MaxBytes)
	if cut || err != nil {
		return "", 0, false
	}
	b, ok := mtef.Native(data)
	if !ok {
		return "", 0, false
	}
	return mtef.Linear(b)
}

// wholeBooks has every workbook's stream held in memory, as an encrypted
// one's is. The tests set it, to compare the two ways of reading.
var wholeBooks = false

// load reads into memory the stream the reader of the file's format
// reads whole: a document's, a presentation's, and a workbook's where it
// is encrypted or cannot be read throughout. The stream is no larger
// than the file, which Limits.MaxInputBytes bounds.
func (f *File) load() error {
	if f.info.Format == detect.Doc {
		s, err := f.stream("WordDocument")
		if err != nil {
			return fmt.Errorf("gofastmsbin: the document's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		data, _, err := unit.ReadAll(s, s.Size())
		if err != nil && len(data) == 0 {
			return fmt.Errorf("gofastmsbin: the document's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		if err != nil {
			f.opened = append(f.opened, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning,
				Message: fmt.Sprintf("the document's stream breaks off after %d of %d bytes; what was read of it is used", len(data), s.Size())})
		}
		if data == nil {
			data = []byte{} // an empty stream is still the document's
		}
		f.word = data
		if f.info.Encryption != "" {
			// An encrypted document: its table stream, which the flags
			// of its first bytes name, and its data stream are read and
			// decrypted with it.
			read := func(name string) []byte {
				b := []byte{}
				if s, err := f.stream(name); err == nil {
					if got, _, _ := unit.ReadAll(s, s.Size()); got != nil {
						b = got
					}
				}
				return b
			}
			if f.info.Version == detect.Word97 {
				name := "0Table"
				if len(data) > 11 && data[11]&0x02 != 0 {
					name = "1Table"
				}
				f.wordTable = read(name)
			}
			f.wordData = read("Data")
			return f.decryptWord(f.wordTable, f.wordData)
		}
		return nil
	}
	if f.info.Format == detect.Ppt {
		// A presentation saved for PowerPoint 95 and 97 both keeps the
		// one this library reads in a storage of its own.
		var in []string
		if f.cf.Has(detect.DualStorage, "PowerPoint Document") {
			in = []string{detect.DualStorage}
		}
		open := func(name string) (unit.Stream, error) { return f.cf.Open(append(in[:len(in):len(in)], name)...) }
		s, err := open("PowerPoint Document")
		if err != nil {
			return fmt.Errorf("gofastmsbin: the presentation's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		data, _, err := unit.ReadAll(s, s.Size())
		if err != nil && len(data) == 0 {
			return fmt.Errorf("gofastmsbin: the presentation's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
		}
		if err != nil {
			f.opened = append(f.opened, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning,
				Message: fmt.Sprintf("the presentation's stream breaks off after %d of %d bytes; what was read of it is used", len(data), s.Size())})
		}
		if data == nil {
			data = []byte{} // an empty stream is still a presentation's
		}
		f.deck = data
		f.deckStream = strings.Join(append(in[:len(in):len(in)], "PowerPoint Document"), "/")
		// Where the last edit is: the Current User stream says.
		if cu, err := open("Current User"); err == nil {
			var head [20]byte
			if n, _ := cu.ReadAt(head[:], 0); n == len(head) {
				f.currentEdit = binary.LittleEndian.Uint32(head[16:])
			}
		}
		// The pictures of the shapes. Where they are not asked for, those
		// that are drawings of Windows are read all the same, for the text
		// in them; the others then only where the file is decrypted.
		if s, err := open("Pictures"); err == nil {
			if f.opts.Images == gofastcore.ImagesNone && f.info.Encryption == "" {
				f.drawings = s
			} else {
				f.pictures, _, _ = unit.ReadAll(s, s.Size())
			}
		}
		if f.info.Encryption != "" {
			return f.decryptDeck()
		}
		return nil
	}
	if f.info.Format != detect.Xls {
		return nil
	}
	name := "Workbook"
	if !f.cf.Has(name) {
		name = "Book"
	}
	f.bookName = name
	s, err := f.stream(name)
	if err != nil {
		return fmt.Errorf("gofastmsbin: the workbook's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
	}
	// A workbook that is not encrypted, and whose stream can be read
	// throughout, is not held in memory: each sheet reads its own
	// records of it.
	if whole, ok := s.(interface{ Whole() bool }); ok && f.info.Encryption == "" && !wholeBooks && whole.Whole() {
		f.bookStream = s
		return nil
	}
	data, _, err := unit.ReadAll(s, s.Size())
	if err != nil && len(data) == 0 {
		return fmt.Errorf("gofastmsbin: the workbook's stream cannot be read: %s: %w", clean.Label(err.Error()), gofastcore.ErrMalformed)
	}
	if err != nil {
		f.opened = append(f.opened, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning,
			Message: fmt.Sprintf("the workbook's stream breaks off after %d of %d bytes; what was read of it is used", len(data), s.Size())})
	}
	if data == nil {
		data = []byte{} // an empty stream is still the workbook's
	}
	f.book = data
	if f.info.Encryption != "" {
		return f.decryptBook()
	}
	return nil
}

// Close closes the file if Open opened it. The File must not be used
// afterwards.
func (f *File) Close() error {
	if f.closer == nil {
		return nil
	}
	return f.closer.Close()
}

// Format returns the kind of file: "doc", "xls" or "ppt". A template is
// the format it is a template of.
func (f *File) Format() string { return f.source.Format }

// Source returns what is known of where the document came from, as in
// gofastcore.Document.Source.
func (f *File) Source() gofastcore.Source { return f.source }

// Metadata returns the document's properties.
func (f *File) Metadata() gofastcore.Metadata { return f.meta }

// NumParts returns the number of parts: 1 for a Word document, the
// number of sheets of a workbook, the number of slides of a
// presentation. A workbook or presentation with none has one part, which
// says so. A document that stores what it shows nowhere (defined names,
// macro code) has one more, last, of kind gofastcore.PartStored; it comes
// with the whole document, not with a range of parts.
func (f *File) NumParts() int { return f.parts }

// Sheet is a sheet of a workbook as the workbook lists it.
type Sheet struct {
	// Number is the sheet's part number, from 1.
	Number int
	// Name is the sheet's name.
	Name string
	// Hidden says the workbook marks the sheet hidden.
	Hidden bool
}

// Sheets lists the sheets of a workbook in order, without reading them.
// It is empty for other formats.
func (f *File) Sheets() []Sheet {
	f.mu.Lock()
	sess := f.sess
	f.mu.Unlock()
	if sess == nil {
		return nil
	}
	book, ok := sess.src.(*xls.Book)
	if !ok {
		return nil
	}
	var out []Sheet
	for i, sh := range book.Sheets() {
		out = append(out, Sheet{Number: i + 1, Name: sh.Name, Hidden: sh.Hidden})
	}
	return out
}

// tree gives ctx the budgets a document and the files embedded in it
// share: the text it may hold, and the bytes it may decode.
func (f *File) tree(ctx context.Context) (_ context.Context, done func()) {
	ctx, room := gofastcore.WithTextBudgetFor(ctx, f.opts.Limits, f.size)
	ctx, decoded := gofastcore.WithDecodeBudget(ctx, f.opts.Limits, DefaultMaxDecodedBytes)
	return ctx, func() {
		decoded.Close()
		room.Close()
	}
}

// record keeps what reading a part found out about the document. Most
// parts find out nothing, and of those nothing is kept: what a File holds
// on to does not grow with the parts read.
func (f *File) record(index int, t *unit.Tally) {
	empty := t.Empty()
	f.mu.Lock()
	if empty {
		delete(f.tallies, index)
	} else {
		f.tallies[index] = t
	}
	f.mu.Unlock()
}

// known returns copies of what the parts read so far found out, in the
// order of the parts, and after them what handing on the embedded files
// found out, if they have been.
func (f *File) known() (*session, []*unit.Tally) {
	f.mu.Lock()
	defer f.mu.Unlock()
	indexes := make([]int, 0, len(f.tallies))
	for index := range f.tallies {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)
	out := make([]*unit.Tally, 0, len(indexes)+1)
	for _, index := range indexes {
		tally := *f.tallies[index]
		out = append(out, &tally)
	}
	if f.handed != nil {
		tally := *f.handed
		out = append(out, &tally)
	}
	return f.sess, out
}

// hand hands the embedded objects to Options.Child and returns the
// results, with what it found out about the document: the links to files
// outside it, the objects that could not be read, the bounds met. With a
// limit met, or no text left to take, the objects are listed and not
// read.
func (f *File) hand(ctx context.Context, limited bool) ([]*gofastcore.Document, *unit.Tally) {
	read := !limited && !gofastcore.TextBudgetFrom(ctx).Spent()
	res := embed.Hand(ctx, f.cf, &f.opts, f.handedObjects(), read)
	// A workbook's objects stand on the sheets that name their storages:
	// the sheet's part and the cell the object is anchored to.
	f.mu.Lock()
	sess := f.sess
	f.mu.Unlock()
	if sess != nil {
		if book, ok := sess.src.(*xls.Book); ok {
			for _, c := range res.Children {
				if o := c.Source.Origin; o != nil && o.Part == 0 {
					if at, ok := book.ObjectAt(o.Loc.Path); ok {
						o.Part, o.Loc.Range = at.Part, grid.CellName(at.Row, at.Col)
					}
				}
			}
		}
	}
	if f.info.Format == detect.Doc {
		// A Word document's objects stand in its body, the one part with
		// text (its headers and notes are read into it).
		for _, c := range res.Children {
			if o := c.Source.Origin; o != nil && o.Part == 0 {
				o.Part = 1
			}
		}
	}
	// A presentation keeps its embedded objects in records of its
	// stream, each a compound file.
	if deck, ok := sess.src.(*ppt.Deck); ok {
		handing := read && f.opts.Child != nil
		objects, limited := deck.Objects(ctx, handing)
		res.Limited = res.Limited || limited
		slideOf := deck.ObjectSlides()
		first := len(res.Children)
		for _, o := range objects {
			name, mime, _ := deckObject(&o)
			if o.Damaged {
				res.Damaged = append(res.Damaged, name)
			}
			if o.Damaged && handing {
				// As embed.Hand gives an object of nothing that could be
				// read.
				d := gofastcore.New("")
				d.Source.Name, d.Source.MIME, d.Source.Size = name, mime, o.Size
				d.Warn(gofastcore.SeverityError, gofastcore.WarnChildFailed, "its storage is damaged: nothing of it could be read")
				res.Children = append(res.Children, d)
			} else if o.Data == nil || !handing {
				res.Children = append(res.Children, f.opts.ExtractChild(ctx, name, mime, nil, o.Size))
			} else {
				// o.Data is expanded for this call, or is a record of the
				// presentation's stream, which is read into a buffer of
				// its own and, once decrypted, never written into again.
				res.Children = append(res.Children, f.opts.ExtractChild(ctx, name, mime, gofastcore.OwnedBytes(o.Data), o.Size))
			}
		}
		// Each stands on the first slide that shows it.
		for n, o := range objects {
			if at := first + n; at < len(res.Children) {
				if slide := slideOf[o.ID]; slide > 0 && res.Children[at].Source.Origin == nil {
					res.Children[at].Source.Origin = &gofastcore.ChildPlace{Part: slide}
				}
			}
		}
	}
	tally := &unit.Tally{External: res.Links, Damaged: res.Damaged, Limited: res.Limited}
	if res.Equations > 0 {
		tally.Unread = map[string]int{unit.UnreadEquations: res.Equations}
	}
	var lost warn.Lost
	lost.Add(warn.CapObjectDepth, res.Deep)
	lost.Add(warn.CapName, res.NamesCut)
	tally.Warnings = lost.Warnings()
	if res.Limited {
		tally.Warnings = append(tally.Warnings, gofastcore.Warning{Code: gofastcore.WarnLimitExceeded, Severity: gofastcore.SeverityError,
			Message: gofastcore.DecodeLimitMessage("the embedded files from there on are listed and not read")})
	}
	f.mu.Lock()
	f.handed = tally
	f.mu.Unlock()
	return res.Children, tally
}

// deckObject says what an embedded object of a presentation is, from the
// streams its directory names, and what reads it. An object that is only
// listed is expanded no further than finding its directory takes.
func deckObject(o *ppt.Object) (name, mime string, content io.ReaderAt) {
	name, mime = "object"+strconv.FormatUint(uint64(o.ID), 10), "application/x-ole-storage"
	switch {
	case o.Data != nil:
		content = bytes.NewReader(o.Data)
	case o.Peek != nil:
		content = o.Peek
	default:
		return name, mime, nil
	}
	if cf, err := cfb.OpenDirectory(content, o.Size); err == nil {
		if in := detect.Compound(cf); in.Format != "" {
			name, mime = name+"."+in.Format, detect.MIME(in.Format)
		}
	}
	return name, mime, content
}

// Children extracts the files embedded in the document (a workbook in a
// Word document, a document in a document) through Options.Child, and
// returns them as in gofastcore.Document.Children. With no Options.Child
// each is listed, not extracted. They have what the parts read last left
// of the text the document may hold (Limits.MaxTextBytes), as in
// Document.
func (f *File) Children(ctx context.Context) ([]*gofastcore.Document, error) {
	ctx, done := f.tree(ctx)
	defer done()
	f.mu.Lock()
	took := f.took
	limited := false
	for _, t := range f.tallies {
		limited = limited || t.Limited
	}
	f.mu.Unlock()
	text := gofastcore.TextBudgetFrom(ctx)
	for ; took > 0; took -= 1 << 30 {
		text.Take(int(min(took, 1<<30)))
	}
	out, _ := f.hand(ctx, limited)
	return out, ctx.Err()
}

// acquire returns a reading to make a pass with: the one in use if no
// limit has cut it short, otherwise a new one, since what a reading
// keeps after meeting a limit is what the limit left of it.
func (f *File) acquire(ctx context.Context) (*session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.clean {
		sess, err := f.reader()
		if err != nil {
			return nil, f.r.explain(ctx, err)
		}
		f.sess, f.clean = sess, true
	}
	return f.sess, nil
}

// weight is that of session, of the reading in use.
func (f *File) weight(index int) int64 {
	f.mu.Lock()
	sess := f.sess
	f.mu.Unlock()
	return sess.weight(index)
}

// spoil records that a limit has cut a reading short.
func (f *File) spoil(sess *session) {
	f.mu.Lock()
	if f.sess == sess {
		f.clean = false
	}
	f.mu.Unlock()
}

// selection returns the indexes of the parts Options.Parts asks for, cut
// to Options.Limits.MaxParts.
func (f *File) selection() (selected []int, asked int, err error) {
	whole := f.opts.Parts == (gofastcore.PartRange{})
	for i := 0; i < f.parts; i++ {
		// The stored part comes with the whole document only.
		if i == f.stored && !whole {
			continue
		}
		if f.opts.Parts.Contains(i + 1) {
			selected = append(selected, i)
		}
	}
	if len(selected) == 0 {
		return nil, 0, fmt.Errorf("gofastmsbin: the %s has %s, numbered from 1: %w", f.kind(), f.counted(false), gofastcore.ErrNoPartsSelected)
	}
	asked = len(selected)
	if limit := f.opts.Limits.MaxParts; limit > 0 && asked > limit {
		selected = selected[:limit]
	}
	return selected, asked, nil
}

// counted says how many parts the document has: its sheets, slides or
// parts, one or many, and where stored says the stored part is counted
// (a part that File.Part reads by its number, after the others; a range
// of parts never selects it), that part with its number.
func (f *File) counted(stored bool) string {
	n, has := f.parts, f.stored >= 0 && f.stored < f.parts
	if has {
		n--
	}
	noun := f.noun
	if n == 1 {
		noun = strings.TrimSuffix(noun, "s")
	}
	s := strconv.Itoa(n) + " " + noun
	if stored && has {
		s += " and a stored part (" + strconv.Itoa(f.stored+1) + ")"
	}
	return s
}

// kind names the kind of document.
func (f *File) kind() string {
	switch f.source.Format {
	case detect.Xls:
		return "workbook"
	case detect.Ppt:
		return "presentation"
	}
	return "Word document"
}

// pass reads the parts with the given indexes and hands each to yield,
// in order, until yield returns false. window is how many parts may be
// begun and not yet handed on; zero means all of them. paced is for a
// caller that takes the parts one at a time: large parts are then not
// read far ahead of it (see ahead).
//
// With more than one worker, which parts are read before a limit is
// reached depends on which worker gets there first. What a limit leaves
// out must not, so when one is met the parts are read again in order on
// a reading of their own, and those already handed on, which are the
// same in both, are passed over. Each reading counts what it decodes on
// a budget of its own (attempt), taken from the document's only when it
// is the one kept, so that the reading in order has what the first one
// had, whatever the workers decoded.
//
// Each part is read on one of the workers that pictures makes pictures on.
func (f *File) pass(ctx context.Context, selected []int, window int, paced bool, pictures *picture.Delivery, yield func(index int, res *unit.Result) bool) (*session, error) {
	sess, err := f.acquire(ctx)
	if err != nil {
		return nil, err
	}
	outer := ctx
	ctx, decoded := attempt(ctx, &f.opts)
	again := false
	defer func() {
		if !again {
			decoded.Close()
		}
	}()
	sess.src.Begin()
	text := gofastcore.TextBudgetFrom(ctx)
	text.Reset()
	// What the parts take of the text the document may hold is not there
	// for the files they embed, which Children reads later on a budget of
	// its own.
	start := text.Left()
	defer func() {
		f.mu.Lock()
		f.took = start - text.Left()
		f.mu.Unlock()
	}()
	workers := f.opts.Workers
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	workers = min(workers, len(selected))
	// The text drawn in the pictures is settled for the parts in their order,
	// before each is handed on: at which of the places that show a drawing it
	// is given, which takes it from the text the document may hold.
	var drawn metafile.Texts
	if workers <= 1 {
		limited := false
		for _, index := range selected {
			pictures.Enter()
			res := sess.src.Read(ctx, index)
			pictures.Leave()
			if err := ctx.Err(); err != nil {
				return sess, err
			}
			res.Limited = !drawn.Part(ctx, &res.Part) || res.Limited
			limited = limited || res.Limited || sess.src.Limited()
			if limited || text.HeldOver() {
				f.spoil(sess)
			}
			if !yield(index, res) {
				break
			}
		}
		return sess, nil
	}
	// The parts are read by the workers and handed on in their order, each
	// as soon as it and those before it are read. No more than window
	// parts are begun and not yet handed on, so that a caller that takes
	// the parts one at a time holds few of them. With paced set, a caller
	// that is slower than the reading (it writes each part out) is not
	// read far ahead of either: see ahead.
	//
	// Nor are more records read at one time than the text limit has
	// room left for, a byte of text for a byte of records (the weight of
	// a part, where the reader gives one): a part is begun beside others
	// only while those being read and it weigh no more than that. The
	// shapes of a slide and the cells of a sheet take several times
	// their records in memory while they are read, and what the workers
	// read past the limit is read for nothing: the parts are then read
	// again in order. Under a limit of 4 MiB, sixteen workers each
	// reading a slide of 16,000 shapes held 298 MiB, and one slide at a
	// time is what the limit leaves room for.
	if window <= 0 {
		window = len(selected)
	}
	n := len(selected)
	weigh := func(k int) int64 { return sess.weight(selected[k]) }
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	results := make([]*unit.Result, n)
	next, begun, stop := 0, 0, false // the next part to begin; those begun and not handed on
	var reading, held int64          // the weight of the parts being read; of those begun and not handed on
	// may reports whether a part of the given weight may be begun now.
	may := func(weight int64) bool {
		if begun == 0 || weight == 0 {
			return true
		}
		if reading+weight > text.Left() {
			return false
		}
		return !paced || ahead(begun, reading, held, weight)
	}
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				for !stop && ctx.Err() == nil && next < n && !(begun < window && may(weigh(next))) {
					cond.Wait()
				}
				if stop || next >= n || ctx.Err() != nil {
					mu.Unlock()
					return
				}
				k, weight := next, weigh(next)
				next++
				begun++
				reading += weight
				held += weight
				mu.Unlock()
				pictures.Enter()
				res := sess.src.Read(ctx, selected[k])
				pictures.Leave()
				mu.Lock()
				results[k] = res
				reading -= weight
				cond.Broadcast()
				mu.Unlock()
			}
		}()
	}
	// halt has the workers begin nothing more, and waits for what they
	// are reading.
	halt := func() {
		mu.Lock()
		stop = true
		cond.Broadcast()
		mu.Unlock()
		wg.Wait()
	}
	stopped := context.AfterFunc(ctx, func() {
		mu.Lock()
		cond.Broadcast()
		mu.Unlock()
	})
	defer stopped()
	for handed := 0; handed < n; handed++ {
		mu.Lock()
		for results[handed] == nil && ctx.Err() == nil {
			cond.Wait()
		}
		res := results[handed]
		results[handed] = nil
		mu.Unlock()
		if err := ctx.Err(); err != nil {
			halt()
			return sess, err
		}
		res.Limited = !drawn.Part(ctx, &res.Part) || res.Limited
		// A limit met by any part read so far, this one or one after it:
		// the parts not yet handed on are read again, in order. Those
		// handed on were read to their ends with nothing cut, and so are
		// what a reading in order gives. So with the text drawn in pictures
		// that is held beyond the limit: of which pictures it was let go
		// depends on the order.
		if res.Limited || sess.src.Limited() || text.HeldOver() {
			halt()
			f.spoil(sess)
			again = true // what this reading decoded is not counted
			return f.inOrder(outer, selected, handed, pictures, yield)
		}
		more := yield(selected[handed], res)
		mu.Lock()
		begun--
		held -= weigh(handed)
		cond.Broadcast()
		mu.Unlock()
		if !more {
			break
		}
	}
	halt()
	return sess, nil
}

// How far a caller that takes the parts one at a time is read ahead of,
// by the weight of the parts: the bytes of their records, for the sheets
// of a workbook, whose cells take several times that in memory while
// they are read. Small parts are read as many at a time as there are
// workers.
const (
	maxReading = 32 << 20 // the weight of the parts read at one time
	maxHeld    = 64 << 20 // and of those begun and not yet handed on, and of those that wait behind a picture (Parts)
)

// ahead reports whether a part of the given weight may be begun, with
// begun parts not yet handed on, of which those being read weigh reading
// and all of them held. A part is always begun when none is.
func ahead(begun int, reading, held, weight int64) bool {
	return begun == 0 || weight == 0 || reading+weight <= maxReading && held+weight <= maxHeld
}

// inOrder reads the parts one after another on a reading of its own,
// and hands on those after the first handed, which were handed on
// before.
func (f *File) inOrder(ctx context.Context, selected []int, handed int, pictures *picture.Delivery, yield func(index int, res *unit.Result) bool) (*session, error) {
	sess, err := f.reader()
	if err != nil {
		return nil, f.r.explain(ctx, err)
	}
	// It has met the limit too by the end, so it is kept only for what
	// it knows of the document, not to read with again.
	f.mu.Lock()
	f.sess, f.clean = sess, false
	f.mu.Unlock()
	// The reading starts over: what the first attempt took of the text
	// the document may hold is given back, and what it decoded was
	// counted on a budget of its own, which is let go.
	ctx, decoded := attempt(ctx, &f.opts)
	defer decoded.Close()
	sess.src.Begin()
	gofastcore.TextBudgetFrom(ctx).Reset()
	var drawn metafile.Texts
	for k, index := range selected {
		pictures.Enter()
		res := sess.src.Read(ctx, index)
		pictures.Leave()
		if err := ctx.Err(); err != nil {
			return sess, err
		}
		// Of the parts handed on before too: where the text ends depends on
		// them.
		res.Limited = !drawn.Part(ctx, &res.Part) || res.Limited
		if k >= handed && !yield(index, res) {
			break
		}
	}
	return sess, nil
}

// attempt gives a reading of the parts a budget of its own for what it
// decodes, which has what the document has left (ctx's budget, from
// tree). Closing it takes what the reading decoded from the document's.
func attempt(ctx context.Context, opts *gofastcore.Options) (context.Context, *gofastcore.DecodeBudget) {
	return gofastcore.WithDecodeBudget(ctx, opts.Limits, DefaultMaxDecodedBytes)
}

// Document reads the parts Options.Parts selects and returns the
// document, the same one Extract returns.
func (f *File) Document(ctx context.Context) (*gofastcore.Document, error) {
	ctx, done := f.tree(ctx)
	defer done()
	selected, asked, err := f.selection()
	if err != nil {
		return nil, err
	}
	doc := gofastcore.New(f.source.Format)
	doc.Source, doc.Metadata = f.source, f.meta
	warnAll(doc, f.opened)
	if asked > len(selected) {
		warnAll(doc, []gofastcore.Warning{f.capped(asked, len(selected))})
	}
	pictures := picture.NewDelivery(ctx, f.opts.Workers)
	defer pictures.Close()
	var tallies []*unit.Tally
	var parts given
	hand := func() bool {
		index, res := parts.next()
		doc.Parts = append(doc.Parts, res.Part)
		tally, kept := res.Tally, res.Tally
		tallies = append(tallies, &tally)
		f.record(index, &kept)
		return true
	}
	sess, err := f.pass(ctx, selected, 0, false, pictures, func(index int, res *unit.Result) bool {
		parts.add(index, res, 0)
		return pictures.Part(&res.Part, res.Marks, hand)
	})
	if err == nil && !pictures.End() {
		err = ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	limited := false
	for _, t := range tallies {
		limited = limited || t.Limited
	}
	children, handed := f.hand(ctx, limited)
	doc.Children = children
	warnAll(doc, sess.src.Summary(append(tallies, handed, f.fileTally())))
	doc.Warnings = oneEach(doc.Warnings)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return doc, nil
}

// capped is the warning that fewer parts are given than were asked for.
func (f *File) capped(asked, given int) gofastcore.Warning {
	return gofastcore.Warning{Code: gofastcore.WarnLimitExceeded, Severity: gofastcore.SeverityError,
		Message: fmt.Sprintf("%d %s were asked for; the first %d are given", asked, f.noun, given)}
}

// Parts returns an iterator over the parts Options.Parts selects, in
// order. Each part is read when the loop reaches it, a few ahead with
// more than one worker, and is the caller's to keep or let go. The bytes
// of a picture that several parts show (Options.Images) come with the
// first of them.
//
// The iterator yields an error, with an empty part, and stops: when no
// part is selected (gofastcore.ErrNoPartsSelected), when ctx is
// cancelled, or when the file can no longer be read. A part that is
// damaged or cut short by a limit is not an error: it is yielded with a
// warning that says so.
//
// What the parts say about the document as a whole is in Warnings and
// Children once they have been read.
func (f *File) Parts(ctx context.Context) iter.Seq2[gofastcore.Part, error] {
	return func(yield func(gofastcore.Part, error) bool) {
		ctx, done := f.tree(ctx)
		defer done()
		selected, _, err := f.selection()
		if err == nil {
			err = ctx.Err()
		}
		if err != nil {
			yield(gofastcore.Part{}, err)
			return
		}
		workers := f.opts.Workers
		if workers <= 0 {
			workers = runtime.GOMAXPROCS(0)
		}
		pictures := picture.NewDelivery(ctx, workers)
		defer pictures.Close()
		stopped := false
		var parts given
		hand := func() bool {
			index, res := parts.next()
			tally := res.Tally
			f.record(index, &tally)
			stopped = !yield(res.Part, nil)
			return !stopped
		}
		_, err = f.pass(ctx, selected, 4*workers, true, pictures, func(index int, res *unit.Result) bool {
			parts.add(index, res, f.weight(index))
			more := pictures.Part(&res.Part, res.Marks, hand)
			// For pass these parts are handed on. Where pictures keeps them
			// behind one still being made, they wait to no more than
			// maxHeld, and the reading goes on when they are handed on.
			if parts.weight > maxHeld {
				more = pictures.End()
			}
			return more
		})
		// The parts read before an error are handed on before it.
		if !pictures.End() && err == nil {
			err = ctx.Err()
		}
		if err != nil && !stopped {
			yield(gofastcore.Part{}, err)
		}
	}
}

// Part reads the part with the given number, from 1, whether or not
// Options.Parts selects it.
func (f *File) Part(ctx context.Context, number int) (gofastcore.Part, error) {
	ctx, done := f.tree(ctx)
	defer done()
	if number < 1 || number > f.parts {
		return gofastcore.Part{}, fmt.Errorf("gofastmsbin: part %d: the %s has %s, numbered from 1: %w", number, f.kind(), f.counted(true), gofastcore.ErrNoPartsSelected)
	}
	if err := ctx.Err(); err != nil {
		return gofastcore.Part{}, err
	}
	var part gofastcore.Part
	pictures := picture.NewDelivery(ctx, f.opts.Workers)
	defer pictures.Close()
	_, err := f.pass(ctx, []int{number - 1}, 1, false, pictures, func(index int, res *unit.Result) bool {
		return pictures.Part(&res.Part, res.Marks, func() bool {
			part = res.Part
			tally := res.Tally
			f.record(index, &tally)
			return true
		})
	})
	if err == nil && !pictures.End() {
		err = ctx.Err()
	}
	if err != nil {
		return gofastcore.Part{}, err
	}
	return part, nil
}

// Warnings returns the warnings about the document as a whole, as in
// gofastcore.Document.Warnings: those known when the file was opened,
// and those that the parts read so far give rise to (content of a kind
// that is not read, damaged supporting parts, references to things
// outside the file). It is complete once every part has been read.
func (f *File) Warnings() []gofastcore.Warning {
	var doc gofastcore.Document
	warnAll(&doc, f.opened)
	if selected, asked, err := f.selection(); err == nil && asked > len(selected) {
		warnAll(&doc, []gofastcore.Warning{f.capped(asked, len(selected))})
	}
	sess, tallies := f.known()
	warnAll(&doc, sess.src.Summary(append(tallies[:len(tallies):len(tallies)], f.fileTally())))
	return oneEach(doc.Warnings)
}

// given is the parts that a picture.Delivery was given and has not yet
// handed on, which it does in their order: one function hands them all on,
// where one for each part would cost an allocation.
type given struct {
	parts  []givenPart
	weight int64 // of all of them
}

type givenPart struct {
	index  int
	res    *unit.Result
	weight int64
}

func (g *given) add(index int, res *unit.Result, weight int64) {
	g.parts = append(g.parts, givenPart{index, res, weight})
	g.weight += weight
}

// next takes the part to be handed on.
func (g *given) next() (int, *unit.Result) {
	p := g.parts[0]
	g.parts = slices.Delete(g.parts, 0, 1)
	g.weight -= p.weight
	return p.index, p.res
}

// warnAll adds ws to doc through Document.Warn, which bounds how many a
// document keeps.
// oneEach makes each shared code a single warning, as go-fast-core asks:
// where the file and its reading raise one twice for different reasons
// (a damaged compound file, and a presentation whose last edit had to be
// looked for), they are one warning naming both, at the higher severity.
// limit.exceeded is said once per bound, and stays as it is.
func oneEach(ws []gofastcore.Warning) []gofastcore.Warning {
	out := ws[:0:0]
	at := map[string]int{}
	for _, w := range ws {
		if w.Code == gofastcore.WarnLimitExceeded || w.Code == gofastcore.WarnWarningsOmitted {
			out = append(out, w)
			continue
		}
		if i, ok := at[w.Code]; ok {
			out[i].Message += "; " + w.Message
			out[i].Severity = max(out[i].Severity, w.Severity)
			continue
		}
		at[w.Code] = len(out)
		out = append(out, w)
	}
	return out
}

func warnAll(doc *gofastcore.Document, ws []gofastcore.Warning) {
	for _, w := range ws {
		doc.Warn(w.Severity, w.Code, w.Message)
	}
}

// handedObjects returns the embedded objects hand hands on, in its
// order: in a Word document, not those read in place (an equation in its
// paragraph, a Microsoft Graph chart), which are no files.
func (f *File) handedObjects() []embed.Object {
	if f.info.Format != detect.Doc || f.info.Version != detect.Word97 {
		return f.objects
	}
	objects := make([]embed.Object, 0, len(f.objects))
	for _, o := range f.objects {
		f.mu.Lock()
		chart := len(o.Path) == 2 && f.wordCharts[o.Path[1]]
		f.mu.Unlock()
		if _, _, ok := equationIn(f.cf, o.Path...); !ok && !chart {
			objects = append(objects, o)
		}
	}
	return objects
}

// wordObjectChild returns the number among the children of the Word
// document's embedded object with the given number (ObjectPool/_id),
// once its body is read (doc.Config.ObjectChild).
func (f *File) wordObjectChild(id uint32) (int, bool) {
	return embed.ChildOf(f.cf, f.handedObjects(), "ObjectPool", "_"+strconv.FormatUint(uint64(id), 10))
}

// looks is what one reading asks of the embedded objects for the pictures that
// show what they look like: once for each, as any number of shapes can show
// one.
type looks struct {
	f        *File
	mu       sync.Mutex
	children map[string]int  // of a workbook, the numbers of its children by their storages' names
	read     map[string]look // whether an object is read, by its path
}

type look struct{ reads, over bool }

// child returns the number among the children of the workbook's embedded object
// in the storage of the given name, 0 for one that is none
// (xls.Config.ObjectChild).
func (l *looks) child(storage string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.children == nil {
		l.children = map[string]int{}
		n := 0
		for _, o := range l.f.objects {
			if embed.Hands(l.f.cf, o) {
				n++
				l.children[strings.Join(o.Path, "/")] = n
			}
		}
	}
	return l.children[storage]
}

// reads reports whether the embedded object at path is a file that is read
// (embed.Reads), and has the text drawn in the picture of it: that of an icon
// is its label.
func (l *looks) reads(ctx context.Context, path string) (reads, over bool) {
	if l.f.opts.Child == nil || l.f.opts.ChildReads == nil {
		return false, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	was, ok := l.read[path]
	if !ok {
		for _, o := range l.f.objects {
			if strings.Join(o.Path, "/") == path {
				if embed.Icon(l.f.cf, o) {
					break // the text is the label of the icon, which no file has
				}
				was.reads, was.over = embed.Reads(ctx, l.f.cf, l.f.size, &l.f.opts, o)
				break
			}
		}
		if l.read == nil {
			l.read = map[string]look{}
		}
		l.read[path] = was
	}
	return was.reads, was.over
}

// wordReads is reads for the object of a Word document with the given number
// (doc.Config.ObjectReads).
func (l *looks) wordReads(ctx context.Context, id uint32) (reads, over bool) {
	return l.reads(ctx, "ObjectPool/_"+strconv.FormatUint(uint64(id), 10))
}

// deckObjectReads reports whether an embedded object of a presentation is a
// file that is read (ppt.Config.ObjectReads).
func (f *File) deckObjectReads(o *ppt.Object) bool {
	if f.opts.Child == nil || f.opts.ChildReads == nil {
		return false
	}
	name, mime, content := deckObject(o)
	return content != nil && f.opts.ReadsChild(name, mime, content, o.Size)
}
