package xls

import (
	"bytes"
	"cmp"
	"context"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/numfmt"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/media"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
	"github.com/go-fast-docs/go-fast-msbin/internal/ptg"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Config is what the caller gives beyond the workbook stream.
type Config struct {
	// MaxCells bounds the cells kept from the workbook, all sheets
	// together.
	MaxCells int64
	// Stored reads into the stored part what the file stores besides
	// what this reader finds (the source of its macros), or is nil if
	// there is nothing.
	Stored func(ctx context.Context, part *stored.Part)
	// HasStored says Stored has something to read.
	HasStored bool
	// PivotCache returns the stream of the pivot cache with the given
	// number, in the _SX_DB_CUR storage (_SX_DB for Excel 5 and 95), or
	// nil.
	// path is the stream's path in the compound file.
	PivotCache func(id uint16, biff5 bool) (data []byte, path string)
	// ObjectChild returns the number among the document's children, from 1,
	// of the embedded object whose storage has the given name, 0 for one that
	// is no child (a link, an equation), and ObjectReads whether it is a file
	// that Options.Child can be expected to read (Options.ReadsChild): the
	// text drawn in the picture of it is then in that child, and is not given
	// twice. over says that the decode budget of ctx ran out.
	ObjectChild func(storage string) int
	ObjectReads func(ctx context.Context, storage string) (reads, over bool)
	// Stream is the path of the workbook's stream in the compound file
	// (Workbook, or Book), which what is at no cell of a sheet records
	// its location by: a page header's or footer's record, a defined
	// name's, a macro sheet's records. It is empty where the stream has
	// no path a reader could follow (a chart's own workbook): those
	// blocks then have no location.
	Stream string
}

// recordLoc returns the location of n bytes of records at offset at of
// the workbook's stream: a record with its header, and the CONTINUE
// records it runs on into. There is none where the stream has no path.
func (b *Book) recordLoc(at, n int) gofastcore.Location {
	if b.cfg.Stream == "" || at < 0 || n <= 0 {
		return gofastcore.Location{}
	}
	return gofastcore.Location{Path: b.cfg.Stream, Offset: int64(at), Length: int64(n)}
}

// sheetRef is a sheet as the workbook lists it.
type sheetRef struct {
	name   string
	clean  clean.Counts // what cleaning its name counted
	pos    int          // where its records begin in the stream
	place  int          // its place among the BoundSheet records, which formulas name it by
	hidden bool         // hidden, or hidden so that only a program can show it
	kind   byte         // dtWorksheet and the like
}

// sheetPlace is where the records of a sheet are.
type sheetPlace struct {
	pos, size int
}

// The kinds of sheet a BoundSheet8 record names ([MS-XLS] 2.4.28).
const (
	dtWorksheet = 0x00 // a worksheet or a dialog sheet
	dtMacro     = 0x01
	dtChart     = 0x02
	dtVBA       = 0x06 // a module of the VBA project: not a sheet
)

// cellStyle is what a cell format means for the text of a cell.
type cellStyle struct {
	format  *numfmt.Format
	general bool        // the format is General
	symbol  symbol.Font // the cell's font, if it is a symbol font: its text is codes
}

var plainStyle = cellStyle{format: numfmt.General(), general: true}

// Book is a workbook opened for reading a sheet at a time. What the
// sheets share (the list of them, the cell formats, the shared strings)
// is read when it is opened, and does not change after.
type Book struct {
	// objects are where the embedded objects stand, by the name of their
	// storage (MBD and eight hex digits), as the sheets read them.
	objMu   sync.Mutex
	objects map[string]ObjectPlace

	pics media.Pictures

	// The workbook's stream: held whole in data, or read from src a part
	// at a time, each sheet its own records. size is its length.
	data     []byte
	src      io.ReaderAt
	size     int
	listed   bool // the sheets are known: what they share has been read
	opts     *gofastcore.Options
	cfg      Config
	date1904 bool
	// biff5 says the workbook is of Excel 5 or 95, whose strings are
	// bytes in the code page cp.
	biff5   bool
	cp      int
	cpNamed int // the code page the file names, where cp is not it
	refs    []sheetRef
	// starts is where the sheets' records begin, in order (Weight).
	starts     []int
	startsOnce sync.Once
	styles     []cellStyle
	text       string   // the shared strings, one after another
	ends       []uint32 // where each ends in text
	// rich has, for the shared strings that change font partway, where
	// each change is and which symbol font the text is in from there, if
	// it is one. It is kept only for a workbook that has a symbol font.
	rich      map[uint32][]fontRun
	tables    int // how many tables of shared strings were read
	fonts     []symbol.Font
	dirty     []dirtyString  // the shared strings cleaning changed, in order (counts.go)
	marks     []clean.Counts // what cleaning counted in the names formulas use (mark)
	undecoded int            // characters of the names of sheets and formats that their code page does not define

	// places is where the records of each sheet begin, and how many bytes
	// of them there are at most, in the order of the BoundSheet records.
	places []sheetPlace

	// codes are the number formats the workbook defines, by number.
	codes map[int]string

	// pictures is the store of pictures the shapes of the sheets show.
	pictures []officeart.StoreEntry

	// What formulas refer to outside themselves, and what the workbook
	// stores and shows on no sheet (formulas.go).
	formulas    ptg.Book
	names       []definedName
	external    int       // links to other workbooks and files
	unreadNames int       // defined names whose formulas are not read back
	macroSheets bool      // the workbook has sheets of macros
	modules     int       // the modules of the VBA project it lists among its sheets
	lost        warn.Lost // what the bounds left out of the stored part
	damaged     []string  // what could not be read to its end
	docLost     warn.Lost

	cells atomic.Int64 // cells that may still be kept

	// The pivot caches the workbook lists (pivotcache.go).
	caches    []pivotCache
	cacheFull bool // the one being described is past the bound
	// cacheDates counts the dates of the caches read that are not dates
	// that can be read, kept as written in their tables (cacheValue).
	cacheDates int
}

// Open reads what the sheets of the workbook in data, a Workbook stream,
// share. It does not fail: what could not be read is reported by
// Summary, and a workbook that lists no sheets has one part that says
// so.
func Open(data []byte, opts *gofastcore.Options, cfg Config) *Book {
	b := &Book{data: data, size: len(data), opts: opts, cfg: cfg}
	b.globals()
	b.cells.Store(cfg.MaxCells)
	return b
}

// OpenStream is Open for a workbook stream that is not held in memory:
// size bytes of src, which must be readable throughout and from several
// goroutines at once. What the sheets share is read now; each sheet's
// records are read when the sheet is, and let go after. The document is
// the same as with Open.
func OpenStream(src io.ReaderAt, size int64, opts *gofastcore.Options, cfg Config) *Book {
	b := &Book{src: src, size: int(min(size, math.MaxInt32)), opts: opts, cfg: cfg}
	b.globals()
	b.cells.Store(cfg.MaxCells)
	return b
}

// The parts of a stream that is not held whole: the first of what the
// sheets share, and how much more is read at a time where records run on
// past what was read.
const (
	firstChunk = 256 << 10
	maxChunk   = 8 << 20
)

// at puts a cursor on the stream for the records that begin at pos, and
// returns where they begin in the cursor's data. A stream held whole is
// the data. Of one that is not, the data is the records from pos to
// where the next sheet's begin, or the first of the stream where the
// sheets are not yet known; it grows if the records run on, so that what
// is read is what would be read of the whole stream.
func (b *Book) at(c *cursor, pos int) int {
	if b.src == nil {
		c.data = b.data
		return pos
	}
	c.data = nil
	if pos < 0 || pos >= b.size {
		return 0
	}
	end := b.size
	if !b.listed {
		end = min(pos+firstChunk, b.size)
	}
	for _, other := range b.refs {
		if other.pos > pos && other.pos < end {
			end = other.pos
		}
	}
	read := func(have []byte, n int) []byte {
		from := pos + len(have)
		n = min(n, b.size-from)
		if n <= 0 {
			return have
		}
		// Room for it, and no copy of what is not yet read.
		at := len(have)
		have = slices.Grow(have, n)[:at+n]
		got, _ := b.src.ReadAt(have[at:], int64(from))
		return have[:at+max(got, 0)]
	}
	c.data = read(nil, end-pos)
	c.more = func(have []byte) []byte {
		return read(have, min(max(len(have), firstChunk), maxChunk))
	}
	return 0
}

// fontRun says that from the byte at of a string its text is in the
// symbol font, or in a font that is not one.
type fontRun struct {
	at   uint32
	font symbol.Font
}

// xf is a cell format: the numbers of its font and its number format.
type xf struct{ font, format uint16 }

// globals reads the first substream of the workbook: from its BOF record
// to its EOF.
func (b *Book) globals() {
	defer func() { b.listed = true }()
	var c cursor
	start := b.at(&c, 0)
	var fonts []symbol.Font
	var xfs []xf
	codes := map[int]string{}
	var scratch []byte
	var links linkReader
	var group []byte // the records of the drawing group
	at := start
	typ, ok := c.record(at)
	if !ok || typ != recBOF {
		b.damaged = append(b.damaged, "Workbook")
		return
	}
	// The version's high byte says which generation wrote the workbook.
	if len(c.b) >= 2 && le.Uint16(c.b)>>8 == 5 {
		b.biff5, b.cp = true, 1252
		c.cp = b.cp
	}
	ended := false
	for at = c.next; !ended; at = c.next {
		typ, ok := c.record(at)
		if !ok {
			break
		}
		body := c.b
		switch typ {
		case recEOF:
			ended = true
		case recDateMode:
			b.date1904 = len(body) >= 2 && le.Uint16(body) != 0
		case recCodePage:
			// The code page of the workbook's strings, for a workbook
			// that keeps them in one ([MS-XLS] 2.4.52): two values stand
			// for the Macintosh's and for Windows'.
			if b.biff5 && len(body) >= 2 {
				switch cp := int(le.Uint16(body)); cp {
				case 0x8000:
					b.cp = 10000
				case 0x8001:
					b.cp = 1252
				default:
					b.cp, b.cpNamed = cp, cp
					if cp == 1200 || cp == 1201 {
						// UTF-16 is not a code page of strings of
						// bytes. They are read as in a code page that
						// is not known: the ASCII kept, the rest
						// U+FFFD and counted.
						b.cp = cpNotOfBytes
					}
				}
				c.cp = b.cp
			}
		case recFont:
			// The font's name follows fourteen bytes of its properties
			// ([MS-XLS] 2.4.122).
			font := symbol.None
			if len(body) > 16 {
				c.b = body[14:]
				if name, ok := c.shortStr(reuse(scratch)); ok {
					font = symbol.ByName(string(name))
					scratch = name
				}
			}
			if len(fonts) < warn.MaxCellStyles {
				fonts = append(fonts, font)
			} else {
				b.docLost.Add(warn.CapCellStyles, 1)
			}
		case recFormat:
			if len(body) < 5 {
				continue
			}
			if len(codes) >= warn.MaxNumberFormats {
				b.docLost.Add(warn.CapNumberFormats, 1)
				continue
			}
			c.b = body[2:]
			read := c.str
			if b.biff5 {
				read = c.shortStr // its length is in a byte
			}
			if code, ok := read(reuse(scratch)); ok {
				// Text a format writes into a cell is text like any other.
				var n clean.Counts
				codes[int(le.Uint16(body))], n = clean.StringCounts(code, clean.Ligatures)
				b.docLost.Cleaned(n)
				scratch = code
			}
		case recXF:
			if len(body) < 4 {
				continue
			}
			if len(xfs) >= warn.MaxCellStyles {
				b.docLost.Add(warn.CapCellStyles, 1)
				continue
			}
			xfs = append(xfs, xf{font: le.Uint16(body), format: le.Uint16(body[2:])})
		case recBoundSheet:
			if len(body) < 8 {
				continue
			}
			ref := sheetRef{pos: int(le.Uint32(body)), hidden: body[4]&3 != 0, kind: body[5]}
			c.b = body[6:]
			name, _ := c.shortStr(reuse(scratch))
			scratch = name
			// A formula names a sheet by its place in this list, the
			// modules of the VBA project among them.
			ref.place = len(b.places)
			if len(b.places) < warn.MaxSheets {
				b.places = append(b.places, sheetPlace{pos: ref.pos})
			}
			if len(links.sheets) < warn.MaxSheets {
				// Counted below, where the name is the sheet's.
				shown, _ := clean.StringCounts(name, clean.Prose)
				links.sheets = append(links.sheets, clean.Label(shown))
			}
			if ref.kind == dtVBA {
				// A module: its source is read with the VBA project, or,
				// where the file has none that can be found, counted
				// (Modules).
				b.modules++
				continue
			}
			b.macroSheets = b.macroSheets || ref.kind == dtMacro
			if len(b.refs) >= warn.MaxSheets {
				b.docLost.Add(warn.CapSheets, 1)
				continue
			}
			text, counts := clean.StringCounts(name, clean.Prose)
			ref.name, ref.clean = b.docLost.Label(text), counts
			b.refs = append(b.refs, ref)
		case recSST:
			b.fonts = fonts
			b.strings(&c)
		case recMsoDrawingGroup:
			// The drawing group, which holds the pictures: it goes on in
			// records of its own kind and in CONTINUE records.
			group = append(group, body...)
			for {
				if t, ok := c.peek(); !ok || t != recContinue && t != recMsoDrawingGroup {
					break
				}
				c.record(c.next)
				group = append(group, c.b...)
			}
		case recSupBook:
			links.supBook(b, &c)
		case recExternName:
			if !b.biff5 {
				links.externName(b, &c)
			}
		case recExternSheet:
			if b.biff5 {
				// One record for each sheet formulas name outside this
				// one; an encoded path is another file's.
				if len(body) >= 2 && body[1] == 0x01 {
					b.external++
				}
			} else {
				links.externSheet(b, body)
			}
		case recName:
			links.name(b, &c, at)
		case recSXStreamID, recSXVS, recDConRef, recDConName, recDConBin:
			b.cacheRecord(typ, &c)
		}
	}
	if !ended || c.short {
		b.damaged = append(b.damaged, "Workbook")
	}
	b.undecoded = c.undecoded
	b.formulas.BIFF5, b.formulas.CodePage = b.biff5, b.cp

	formats := map[uint16]*numfmt.Format{}
	b.styles = make([]cellStyle, len(xfs))
	if len(group) > 0 {
		var past int
		b.pictures, past = officeart.Store(group, warn.MaxPictures)
		b.docLost.Add(warn.CapPictures, int64(past))
		if b.opts != nil && b.opts.Images == gofastcore.ImagesNone {
			// Only the drawings of Windows are read, for the text in them:
			// the others need not be held.
			for i := range b.pictures {
				if blip := &b.pictures[i].Blip; officeart.IsDrawing(*blip) {
					blip.Body = bytes.Clone(blip.Body)
				} else {
					*blip = officeart.Rec{}
				}
			}
		}
	}
	b.codes = codes
	// The records of a sheet end where those of the next begin.
	for i := range b.places {
		end := b.size
		for _, other := range b.places {
			if other.pos > b.places[i].pos && other.pos < end {
				end = other.pos
			}
		}
		b.places[i].size = max(end-b.places[i].pos, 0)
	}
	links.finish(b)
	b.judgeCaches()
	b.fonts = fonts
	for i, x := range xfs {
		f, ok := formats[x.format]
		if !ok {
			code, custom := codes[int(x.format)]
			if !custom {
				code = numfmt.Builtin(int(x.format))
			}
			f = b.format(code)
			formats[x.format] = f
		}
		cs := cellStyle{format: f, general: f == numfmt.General(), symbol: b.font(x.font)}
		b.styles[i] = cs
	}
}

// format parses a number format, which writes every digit a number is
// stored with unless Options.Rounded asks for the number as shown.
func (b *Book) format(code string) *numfmt.Format {
	f := numfmt.Parse(code)
	if b.opts == nil || !b.opts.Rounded {
		f = f.Full()
	}
	return f
}

// strings reads the shared strings: the SST record and the CONTINUE
// records after it ([MS-XLS] 2.4.265).
//
// A workbook has one such table. Where a damaged one has another, the
// cells are read by the last, as before, and nothing is kept of those
// before it: what was kept of the fonts and of the cleaning of their
// strings, by their numbers, was applied to the strings that have those
// numbers in the last table, and a cell whose string changed font at a
// byte in the middle of a character of the other string had text that is
// not UTF-8.
func (b *Book) strings(c *cursor) {
	if b.tables++; b.tables == 2 {
		b.damaged = append(b.damaged, "Workbook (more than one table of shared strings)")
	}
	b.rich, b.dirty = nil, b.dirty[:0]
	b.text, b.ends = "", nil
	if len(c.b) < 8 {
		return
	}
	// Each string takes three bytes at least, so the stream bounds how
	// many there can be whatever the record says.
	unique := min(int64(le.Uint32(c.b[4:])), int64(b.size/3))
	c.b = c.b[8:]
	var all strings.Builder
	all.Grow(min(b.size-c.next, 1<<20))
	ends := make([]uint32, 0, min(unique, 1<<16))
	var raw, tmp []byte
	// The fonts of a string's runs matter where one of them is a symbol
	// font, whose text is codes: only a workbook that has such a font
	// keeps them.
	for _, f := range b.fonts {
		c.keepRuns = c.keepRuns || f != symbol.None
	}
	for i := int64(0); i < unique; i++ {
		// A string begins in the record its header fits in: where fewer
		// than three bytes are left, it begins in the next.
		if len(c.b) < 3 && !c.cont() {
			break
		}
		var ok bool
		raw, ok = c.str(reuse(raw))
		if len(c.runs) > 0 {
			b.keepDirty(uint32(i), b.richString(&all, uint32(i), raw, c.runs))
		} else if clean.Plain(raw) {
			all.Write(raw)
		} else {
			var n clean.Counts
			tmp, n = clean.AppendCounts(reuse(tmp), raw, clean.Ligatures)
			b.keepDirty(uint32(i), n)
			all.Write(tmp)
		}
		ends = append(ends, uint32(all.Len()))
		if !ok {
			b.damaged = append(b.damaged, "Workbook (shared strings)")
			break
		}
	}
	c.keepRuns = false
	b.text, b.ends = all.String(), ends
}

// font returns the symbol font with the number a cell format or a run
// names it by. The number four is passed over, so that the fifth font is
// number five ([MS-XLS] 2.5.129).
func (b *Book) font(n uint16) symbol.Font {
	i := int(n)
	if i == 4 {
		return symbol.None
	}
	if i > 4 {
		i--
	}
	if i >= len(b.fonts) {
		return symbol.None
	}
	return b.fonts[i]
}

// richString writes a shared string that changes font partway, a piece
// at a time, and records where in what is written each font begins. It
// returns what cleaning counted.
func (b *Book) richString(all *strings.Builder, index uint32, raw []byte, runs []run) (cleaned clean.Counts) {
	// Where each run begins in raw: a run counts 16-bit units, of which a
	// character outside the first plane is two.
	var out []fontRun
	var piece []byte
	start := all.Len()
	at, unit, next := 0, 0, 0
	flush := func(to int, font symbol.Font) {
		var n clean.Counts
		piece, n = clean.AppendCounts(reuse(piece), raw[at:to], clean.Ligatures)
		cleaned.Add(n)
		all.Write(piece)
		at = to
		out = append(out, fontRun{at: uint32(all.Len() - start), font: font})
	}
	for i := 0; i < len(raw) && next < len(runs); {
		if unit >= int(runs[next].at) {
			flush(i, b.font(runs[next].font))
			next++
			continue
		}
		_, size := utf8.DecodeRune(raw[i:])
		if size == 4 {
			unit++
		}
		unit++
		i += size
	}
	var n clean.Counts
	piece, n = clean.AppendCounts(reuse(piece), raw[at:], clean.Ligatures)
	cleaned.Add(n)
	all.Write(piece)
	// Only strings with a symbol font in them, or that a cell in a symbol
	// font may hold, are kept.
	if b.rich == nil {
		b.rich = map[uint32][]fontRun{}
	}
	b.rich[index] = out
	return cleaned
}

// shared returns the shared string with the given number, or "" for a
// number the table does not have.
func (b *Book) shared(i uint32) string {
	if int64(i) >= int64(len(b.ends)) {
		return ""
	}
	start := uint32(0)
	if i > 0 {
		start = b.ends[i-1]
	}
	return b.text[start:b.ends[i]]
}

// style returns the cell format with the given number. One the file does
// not define is the plain style.
func (b *Book) style(i uint16) *cellStyle {
	if int(i) >= len(b.styles) {
		return &plainStyle
	}
	return &b.styles[i]
}

// SheetInfo is a sheet as the workbook lists it.
type SheetInfo struct {
	Name   string
	Hidden bool
}

// Sheets lists the sheets in the order of the workbook.
func (b *Book) Sheets() []SheetInfo {
	out := make([]SheetInfo, len(b.refs))
	for i, ref := range b.refs {
		out[i] = SheetInfo{Name: ref.name, Hidden: ref.hidden}
	}
	return out
}

// Len returns the number of parts: the sheets, one part for a workbook
// with none, and the stored part if there is one.
func (b *Book) Len() int {
	if i := b.Stored(); i >= 0 {
		return i + 1
	}
	return max(len(b.refs), 1)
}

// Weight returns what the sheet with the given index weighs for the
// reading of several at a time: the bytes of its records. The cells of
// a sheet take several times that in memory while it is read.
func (b *Book) Weight(index int) int64 {
	if index < 0 || index >= len(b.refs) {
		return 0
	}
	// Where the sheets begin, in order: asked for every sheet of a
	// workbook of many, the weight is looked up, not searched for.
	b.startsOnce.Do(func() {
		b.starts = make([]int, len(b.refs))
		for i := range b.refs {
			b.starts[i] = b.refs[i].pos
		}
		slices.Sort(b.starts)
	})
	pos, end := b.refs[index].pos, b.size
	if i, _ := slices.BinarySearch(b.starts, pos+1); i < len(b.starts) && b.starts[i] < end {
		end = b.starts[i]
	}
	return int64(max(end-pos, 0))
}

// Stored returns the index of the stored part, or -1 if there is none.
func (b *Book) Stored() int {
	if !b.cfg.HasStored && len(b.names) == 0 && !b.macroSheets && !b.goneCaches() {
		return -1
	}
	return max(len(b.refs), 1)
}

// Noun names the parts of a workbook.
func (b *Book) Noun() string { return "sheets" }

// Modules returns how many modules of a VBA project the workbook lists
// among its sheets (BoundSheet8 records of type 6): Excel 5/95 lists
// each module sheet so, and Excel 97 to 2003 keeps listing them.
func (b *Book) Modules() int { return b.modules }

// Begin starts a pass over the workbook: the limits count from here.
func (b *Book) Begin() { b.cells.Store(b.cfg.MaxCells) }

// Limited reports whether a limit cut short what the sheets share:
// nothing they share is bounded by a limit the caller sets.
func (b *Book) Limited() bool { return false }

// Read reads the sheet with the given index into a part.
func (b *Book) Read(ctx context.Context, index int) *unit.Result {
	if index == b.Stored() {
		return b.readStored(ctx, index)
	}
	if len(b.refs) == 0 {
		// A workbook with no sheets, or whose list of them could not be
		// read. A document has at least one part, and this one says why
		// it is empty.
		res := &unit.Result{Part: gofastcore.Part{Kind: gofastcore.PartSheet, Number: 1}}
		res.Part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the workbook lists no sheets")
		res.Part.Finish()
		return res
	}
	return b.sheet(ctx, index).result()
}

// Summary turns what was found while the sheets were read into warnings
// about the document.
func (b *Book) Summary(tallies []*unit.Tally) []gofastcore.Warning {
	// What cleaning counted in the sheets' names, and in the shared
	// strings and the names of formulas that the parts give.
	cleaned, names := b.given(tallies)
	for _, t := range tallies {
		cleaned.Add(t.NameCleaned)
	}
	var lost warn.Lost
	lost.Merge(&b.docLost)
	lost.Cleaned(names)
	out := lost.Warnings()
	macros := 0 // the macro sheets read
	for _, t := range tallies {
		if t.Macros {
			macros++
		}
	}
	if macros > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Active: []gofastcore.Active{unit.Count(unit.ActiveMacroSheet, macros)}})
	}
	// The links to other workbooks are the document's, whichever sheets
	// were read.
	if b.external > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{External: b.external})
	}
	if b.unreadNames > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Unread: map[string]int{unreadFormula: b.unreadNames}})
	}
	out = append(out, unit.Summarize(tallies, b.damaged)...)
	twice, noString, badResult, strayString, shortCell := 0, 0, 0, 0, 0
	for _, t := range tallies {
		twice += t.Twice
		noString += t.NoString
		badResult += t.BadResult
		strayString += t.StrayString
		shortCell += t.ShortCell
	}
	if twice > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: twiceMessage(twice)})
	}
	if noString > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: noStringMessage(noString)})
	}
	if badResult > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: badResultMessage(badResult)})
	}
	if strayString > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: strayStringMessage(strayString)})
	}
	if shortCell > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: shortCellMessage(shortCell)})
	}
	if b.undecoded > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnTextUnmappedGlyphs, Severity: gofastcore.SeverityWarning,
			Message: undecodedMessage(b.undecoded, cmp.Or(b.cpNamed, b.cp))})
	}
	warn.Cleaned(func(severity gofastcore.Severity, code, message string) {
		out = append(out, gofastcore.Warning{Code: code, Severity: severity, Message: message})
	}, cleaned, "the shared strings and the sheets' names")
	return out
}

// twiceMessage says how many records of cells were left out because
// another record writes the same cell.
func twiceMessage(n int) string {
	head := "1 record of a cell is left out, as another record of its sheet writes the same cell"
	if n != 1 {
		head = strconv.Itoa(n) + " records of cells are left out, as other records of their sheets write the same cells"
	}
	return head + ": a cell is read from its first record that shows text, or its first record where none does"
}

// noStringMessage says how many formulas state a result of text that
// no String record gives.
func noStringMessage(n int) string {
	head := "1 formula states a result of text and no String record follows it"
	if n != 1 {
		head = strconv.Itoa(n) + " formulas state a result of text and no String record follows them"
	}
	return head + noResultTail
}

// badResultMessage says how many formulas state a result of no kind
// the format has.
func badResultMessage(n int) string {
	head := "1 formula states a result of no kind the format has (a number, text, a truth value, an error or the empty string)"
	if n != 1 {
		head = strconv.Itoa(n) + " formulas state a result of no kind the format has (a number, text, a truth value, an error or the empty string)"
	}
	return head + noResultTail
}

// strayStringMessage says how many String records come where no formula
// awaits one.
func strayStringMessage(n int) string {
	if n == 1 {
		return "1 String record follows no formula that awaits its result of text: the record gives the result of no cell, and is passed over"
	}
	return strconv.Itoa(n) + " String records follow no formula that awaits its result of text: such a record gives the result of no cell, and is passed over"
}

// shortCellMessage says how many records of cells are too short for a
// cell to be read from them.
func shortCellMessage(n int) string {
	if n == 1 {
		return "1 record of a cell is shorter than the part every record of its kind has: the record is passed over, and no cell is read from it"
	}
	return strconv.Itoa(n) + " records of cells are shorter than the part every record of their kind has: such a record is passed over, and no cell is read from it"
}

const noResultTail = ": the file gives no result for such a cell, which is read as showing nothing"

// undecodedMessage says how many characters a code page did not give.
// cpNotOfBytes stands for a code page the file names that strings of
// bytes cannot be in. No code page has the number, so nothing above
// ASCII is decoded.
const cpNotOfBytes = -1

func undecodedMessage(n, cp int) string {
	return strconv.Itoa(n) + " characters in code page " + strconv.Itoa(cp) + ", which it does not define or which is not known here, are U+FFFD"
}

// ObjectPlace is where an embedded object stands: the number of its
// sheet's part, and the cell its top left corner is anchored to.
type ObjectPlace struct {
	Part     int
	Row, Col int32
}

// ObjectAt returns where the embedded object whose storage is named
// storage stands, once its sheet is read; ok is false for one no sheet
// read names.
func (b *Book) ObjectAt(storage string) (ObjectPlace, bool) {
	b.objMu.Lock()
	defer b.objMu.Unlock()
	p, ok := b.objects[storage]
	return p, ok
}

func (b *Book) placeObject(storage string, p ObjectPlace) {
	b.objMu.Lock()
	defer b.objMu.Unlock()
	if b.objects == nil {
		b.objects = map[string]ObjectPlace{}
	}
	if _, ok := b.objects[storage]; !ok {
		b.objects[storage] = p
	}
}
