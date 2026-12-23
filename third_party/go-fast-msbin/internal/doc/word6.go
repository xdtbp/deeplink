package doc

import (
	"context"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/blocktext"
	"github.com/go-fast-docs/go-fast-core/charset"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/fieldcode"
	"github.com/go-fast-docs/go-fast-core/numbering"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Word 6 and Word 95 keep a document in one stream: the text (bytes,
// each run in the code page of its font's character set or else the
// document's; in a file with extended characters, UTF-16), and after it
// the structures that Word 97 moved to a stream of their own. What is
// read of such a document is its text, as paragraphs; its headings, by
// the built-in styles; its tables, by the marks that end their cells;
// the bullets of its lists and their labels of text (word6list.go); its
// footnotes and endnotes; its headers and footers, and its comments with
// their authors
// (word6parts.go); and its fields: their results as text, their codes as
// notes, a HYPERLINK field's result as a link. Of the properties of its
// characters, which are in a coding of this version's own (word6chp.go),
// these are read: hidden text, text a tracked change removed, the
// formatting given as spans, the font (for its code page) and symbols.
// The numbers of numbered paragraphs are read where Word was seen to
// count them (word6list.go). A template's AutoText is not read, and its
// WordBasic macros are named, their code not read (word6macros.go).

// Doc6 is a document of Word 6 or 95 opened for reading.
type Doc6 struct {
	lost   warn.Lost      // what the bounds left out of what is read when the document is opened
	unread map[string]int // what is not read: stories of the headers' text that are no header or footer, and comment text whose references cannot be read
	stream []byte
	opts   *gofastcore.Options
	cfg    Config
	cp     int // the document's code page: of text whose font names no character set
	// wide says the file has the flag fExtChar: its text is in units of
	// two bytes, each a character of the code page of its run (runCoding),
	// a unit past 0xFF its two bytes, the high one first, and one below
	// its low byte (unit6). Saved fast, its pieces are as in Word 97, of
	// units but where a piece says it is of bytes; saved in full, its text
	// is units from fcMin on. Its text is gathered as units (chars6).
	wide   bool
	pieces []piece
	bins   bins6
	// The pages of the properties of characters, the styles' own, and
	// whether any of them says text is hidden or removed.
	chpBins bins6
	styles  []style6
	marks   bool
	fonts   []string // the names of the fonts, by their number
	// fontCP is the code page of each font's character set, 0 for one
	// that names none (the default, symbols, the Macintosh's, the
	// console's): its text is in the document's. mixed says some font's
	// is other than the document's.
	fontCP []int
	mixed  bool
	// symbols says of each font whether it is a symbol font, whose
	// characters are read as Word 97's are (symbol.Font.Rune); symbolic
	// that one is.
	symbols  []symbol.Font
	symbolic bool
	stdFont  int      // the style sheet's standard font, or -1
	sti      []uint16 // of each style, which built-in style it is
	// The lengths of the stories.
	ccpText, ccpFtn, ccpHdd, ccpAtn, ccpEdn int64
	ftn, edn, atn                           notes
	atnAuthor                               []uint16 // of each comment, its author's number
	authors                                 []string // of comments
	hdd                                     []int64  // where each story of the headers' text begins
	dop                                     []byte
	sections                                []section6
	damaged                                 []string
	// macros are the WordBasic macros the template declares
	// (word6macros.go).
	macros []macro6
}

// fontCodePage returns the code page of a font's character set, or 0
// for one that names none.
func fontCodePage(chs byte) int {
	switch chs {
	case 1, 2, 77, 255: // the default, symbols, the Macintosh's, the console's
		return 0
	}
	if cp := charset.ForCharset(int(chs)); cp > 0 {
		if _, ok := charset.CodePage(cp); ok {
			return cp
		}
	}
	return 0
}

// maxFonts6 bounds the fonts of a document whose names are kept.
const maxFonts6 = 1 << 12

// bins6 is the bin table of paragraph properties of this version: page
// numbers in 16 bits.
type bins6 struct {
	fcs []uint32
	pns []uint16
}

// Places in the file information block of this version.
const (
	fib6FcMin     = 0x18
	fib6CcpText   = 0x34
	fib6Stshf     = 0x60
	fib6FndRef    = 0x68
	fib6FndTxt    = 0x70
	fib6AndRef    = 0x78 // the comments' references: CPs and an ATRD of 20 bytes each
	fib6Hdd       = 0xB0 // where the stories of the headers and footers begin
	fib6BteChpx   = 0xB8
	fib6BtePapx   = 0xC0
	fib6Fonts     = 0xD0
	fib6Clx       = 0x160
	fib6EndRef    = 0x1D2
	fib6EndTxt    = 0x1DA
	fib6MinLength = 0x1E2
)

// langCodePage gives the Windows code page of a language, by the low ten
// bits of its identifier.
func langCodePage(lid uint16) int {
	switch lid & 0x3FF {
	case 0x19, 0x02, 0x22, 0x23, 0x2F: // Russian, Bulgarian, Ukrainian, Belarusian, Macedonian
		return 1251
	case 0x05, 0x0E, 0x15, 0x18, 0x1A, 0x1B, 0x24: // Czech, Hungarian, Polish, Romanian, Croatian, Slovak, Slovenian
		return 1250
	case 0x08:
		return 1253
	case 0x1F:
		return 1254
	case 0x0D:
		return 1255
	case 0x01:
		return 1256
	case 0x25, 0x26, 0x27:
		return 1257
	case 0x1E:
		return 874
	case 0x11:
		return 932
	case 0x12:
		return 949
	case 0x04:
		if lid == 0x0404 || lid == 0x0C04 || lid == 0x1404 {
			return 950
		}
		return 936
	}
	return 1252
}

// Open6 opens a document of Word 6 or 95 from its WordDocument stream.
func Open6(stream []byte, opts *gofastcore.Options, cfg Config) (*Doc6, error) {
	if len(stream) < fib6MinLength {
		return nil, errFIB
	}
	d := &Doc6{stream: stream, opts: opts, cfg: cfg}
	d.cp = langCodePage(le.Uint16(stream[6:]))
	long := func(at int) int64 { return max(int64(int32(le.Uint32(stream[at:]))), 0) }
	part := func(at int) []byte {
		fc, lcb := int64(le.Uint32(stream[at:])), int64(le.Uint32(stream[at+4:]))
		if lcb == 0 || fc+lcb > int64(len(stream)) {
			return nil
		}
		return stream[fc : fc+lcb]
	}
	// The fonts say which character set each is in. The document's code
	// page is, where its fonts name one character set other than the
	// Western one, and only one, that set's; otherwise that of its
	// language. A run whose font names a character set, the Western one
	// among them, is in that set's code page (runCoding): a document may mix
	// them, as a Japanese one with German text in a Western font does.
	if b := part(fib6Fonts); len(b) > 2 {
		sets := map[byte]bool{}
		for b = b[2:]; len(b) > 6; {
			size := int(b[0]) + 1
			if size > len(b) {
				break
			}
			switch chs := b[4]; chs {
			case 0, 1, 2, 77, 255: // Western, the default, symbols, the Macintosh's, the console's
			default:
				sets[chs] = true
			}
			// The font's name: bytes up to a zero, after six of other
			// things.
			name := b[min(6, size):size]
			for k, c := range name {
				if c == 0 {
					name = name[:k]
					break
				}
			}
			if len(d.fonts) < maxFonts6 {
				d.fonts = append(d.fonts, string(name))
				d.fontCP = append(d.fontCP, fontCodePage(b[4]))
				d.symbols = append(d.symbols, symbol.ByName(string(name)))
				d.symbolic = d.symbolic || d.symbols[len(d.symbols)-1] != symbol.None
			}
			b = b[size:]
		}
		if len(sets) == 1 {
			for chs := range sets {
				if cp := charset.ForCharset(int(chs)); cp > 0 {
					if _, ok := charset.CodePage(cp); ok {
						d.cp = cp
					}
				}
			}
		}
		for _, cp := range d.fontCP {
			d.mixed = d.mixed || cp != 0 && cp != d.cp
		}
	}
	d.ccpText, d.ccpFtn, d.ccpHdd = long(fib6CcpText), long(fib6CcpText+4), long(fib6CcpText+8)
	d.ccpAtn, d.ccpEdn = long(fib6CcpText+16), long(fib6CcpText+20)
	total := d.ccpText + d.ccpFtn + d.ccpHdd + long(fib6CcpText+12) + d.ccpAtn + d.ccpEdn + long(fib6CcpText+24) + long(fib6CcpText+28)
	fcMin := int64(le.Uint32(stream[fib6FcMin:]))
	flags := le.Uint16(stream[10:])
	d.wide = flags&fib6ExtChar != 0
	switch {
	case flags&fibComplex != 0:
		// Saved fast: a piece table, whose pieces are where they say: of
		// bytes, but in a file with extended characters, where they are
		// as in Word 97.
		var damaged bool
		d.pieces, _, damaged = readPieces(part(fib6Clx), int64(len(stream)), !d.wide)
		if damaged || len(d.pieces) == 0 {
			d.damaged = append(d.damaged, "the piece table")
		}
	case fcMin >= int64(len(stream)):
	case d.wide:
		d.pieces = []piece{{cp: 0, n: min(total, (int64(len(stream))-fcMin)/2), fc: fcMin}}
	default:
		d.pieces = []piece{{cp: 0, n: min(total, int64(len(stream))-fcMin), fc: fcMin, narrow: true}}
	}
	// The pages of paragraph properties, and of the characters'.
	bins := func(b []byte) (t bins6) {
		if len(b) >= 10 {
			n := (len(b) - 4) / 6
			t.fcs, t.pns = make([]uint32, n+1), make([]uint16, n)
			for i := range t.fcs {
				t.fcs[i] = le.Uint32(b[4*i:])
			}
			for i := range t.pns {
				t.pns[i] = le.Uint16(b[4*(n+1)+2*i:])
			}
		}
		return t
	}
	d.bins, d.chpBins = bins(part(fib6BtePapx)), bins(part(fib6BteChpx))
	d.readStyles6(part(fib6Stshf))
	// The font of text whose run and styles name none: the style sheet's
	// standard font, the seventh word of its header (the first of
	// rgftcStandardChpStsh in the later form [MS-DOC] gives as STSHI).
	d.stdFont = -1
	if b := part(fib6Stshf); len(b) >= 2 {
		if head := int(le.Uint16(b)); head >= 14 && 2+head <= len(b) {
			d.stdFont = int(le.Uint16(b[2+12:]))
		}
	}
	d.marks = d.marks6()
	// Of each style, which built-in style it is: the low twelve bits of
	// its first word.
	if b := part(fib6Stshf); len(b) >= 4 {
		if head := int(le.Uint16(b)); 2+head <= len(b) && head >= 4 {
			count := min(int(le.Uint16(b[2:])), maxStyles)
			b = b[2+head:]
			d.sti = make([]uint16, count)
			for i := range d.sti {
				d.sti[i] = 0x0FFF
			}
			for i := 0; i < count && len(b) >= 2; i++ {
				size := int(le.Uint16(b))
				b = b[2:]
				if size > len(b) {
					break
				}
				if size >= 2 {
					d.sti[i] = le.Uint16(b) & 0x0FFF
				}
				b = b[size:]
			}
		}
	}
	note := func(ref, txt int) notes {
		var n notes
		var data []byte
		n.refs, data = plc(part(ref), 2)
		if len(n.refs) > 0 {
			n.refs = n.refs[:len(n.refs)-1]
		}
		if len(n.refs) > maxNotes {
			d.lost.Add(warn.CapNotes, int64(len(n.refs)-maxNotes))
			n.refs = n.refs[:maxNotes]
		}
		n.auto = make([]bool, len(n.refs))
		for i := range n.auto {
			n.auto[i] = 2*i+2 > len(data) || le.Uint16(data[2*i:]) != 0
		}
		n.text, _ = plc(part(txt), 0)
		return n
	}
	d.ftn = note(fib6FndRef, fib6FndTxt)
	d.edn = note(fib6EndRef, fib6EndTxt)
	d.readComments6(part)
	d.dop = part(fib6Dop)
	d.hdd, _ = plc(part(fib6Hdd), 0)
	d.readSections6(part(fib6Sed))
	var damaged bool
	if d.macros, damaged = readMacros6(stream, d.cp); damaged {
		d.damaged = append(d.damaged, "the macro table")
	}
	d.countUnread()
	return d, nil
}

// countUnread counts what a document of this version holds and this
// reader does not read, for input.unread_content: the stories of the
// headers' text past those its flags account for, that have text;
// comments that give no text; comment text where no comment gives any
// (one comment, at least, where the comments' story has text); and a template's AutoText (glossary6). The
// paragraphs given without their numbers are counted as the text is
// read (Read).
func (d *Doc6) countUnread() {
	d.unread = map[string]int{}
	_, others := d.headerStories()
	r := &reader6{d: d, ctx: context.Background(), inNote: true}
	n := 0
	for i, o := range others {
		if i >= maxStories6 {
			break
		}
		for _, b := range r.story(o[0], o[1]) {
			if b.Text != "" {
				n++
				break
			}
		}
	}
	if n > 0 {
		d.unread[unit.UnreadHeaders6] = n
	}
	// Comments that give no text, as read; where none does, the
	// references are not to be trusted, and what is known is that there
	// is comment text, if there is: if the comments' story has text. A
	// story of its last mark alone, which Word writes for a document with
	// no comments, has none.
	lost := 0
	base := d.ccpText + d.ccpFtn + d.ccpHdd
	for i := range d.atn.refs {
		if i >= maxStories6 {
			break
		}
		found := false
		if i+1 < len(d.atn.text) {
			lo, hi := base+d.atn.text[i], base+d.atn.text[i+1]
			if hi <= base+d.ccpAtn && lo < hi {
				for _, b := range r.story(lo, hi) {
					if b.Text != "" {
						found = true
						break
					}
				}
			}
		}
		if !found {
			lost++
		}
	}
	if lost == len(d.atn.refs) {
		lost = 0
		for _, b := range r.story(base, base+d.ccpAtn) {
			if b.Text != "" {
				lost = 1
				break
			}
		}
	}
	if lost > 0 {
		d.unread[unit.UnreadComments6] = lost
	}
	switch entries, whole := d.glossary6(); {
	case entries > 0:
		d.unread[unit.UnreadAutoText6] = entries
	case whole:
		d.unread[unit.UnreadGlossary6] = 1
	}
}

// glossary6 returns what a template's AutoText is: the template says it
// is one (fDot), and at pnNext x 512 in its stream is a file information
// block of this version that says it holds only AutoText (fGlsy), as a
// Word 97 template's glossary document is found (glossary.go). Its
// entries are counted (entries) as its structures declare them, which
// are where Word 97 has its own ([MS-DOC] SttbfGlsy and PlcfGlsy, the
// 10th and 11th pairs of an offset and a length, at 0xA0 and 0xA8),
// their offsets in the stream as the main document's are, and coded as
// the templates of these versions looked at write them: SttbfGlsy is
// its length in two bytes, which counts them, then each entry's name, a
// length byte, that many bytes and a zero; PlcfGlsy is where each entry
// begins, then where the last ends, then the end of the text. Where the
// two do not agree on the number of entries, or cannot be read, the
// entries are not told apart, and whole says the glossary has text. The
// entries are not read.
func (d *Doc6) glossary6() (entries int, whole bool) {
	if le.Uint16(d.stream[10:])&fibDot == 0 {
		return 0, false
	}
	at := int64(le.Uint16(d.stream[8:])) * 512
	if at == 0 || at+fib6MinLength > int64(len(d.stream)) {
		return 0, false
	}
	g := d.stream[at:]
	ident, nFib := le.Uint16(g), le.Uint16(g[2:])
	if ident != 0xA5DC && (nFib < 101 || nFib > 104) || le.Uint16(g[10:])&fibGlsy == 0 {
		return 0, false
	}
	part := func(off int) []byte {
		fc, lcb := int64(le.Uint32(g[off:])), int64(le.Uint32(g[off+4:]))
		if lcb == 0 || fc+lcb > int64(len(d.stream)) {
			return nil
		}
		return d.stream[fc : fc+lcb]
	}
	names := -1
	if b := part(fib6SttbfGlsy); len(b) >= 2 && int(le.Uint16(b)) == len(b) {
		names = 0
		for p := 2; p < len(b); names++ {
			p += 1 + int(b[p]) + 1
			if p > len(b) {
				names = -1
				break
			}
		}
	}
	if cps, _ := plc(part(fib6PlcfGlsy), 0); names >= 0 && len(cps) == names+2 {
		return names, false
	}
	return 0, int32(le.Uint32(g[fib6CcpText:])) > 0
}

// The places of the glossary's own structures in the file information
// block of these versions.
const (
	fib6SttbfGlsy = 0xA0
	fib6PlcfGlsy  = 0xA8
)

// maxStories6 bounds the stories of the headers and footers looked at.
const maxStories6 = 1 << 12

// istd returns the style of the paragraph whose last character is at the
// stream offset fc, or -1.
func (d *Doc6) istd(fc int64) int {
	t := &d.bins
	i := sort.Search(len(t.pns), func(i int) bool { return int64(t.fcs[i+1]) > fc })
	if i >= len(t.pns) || int64(t.fcs[i]) > fc {
		return -1
	}
	at := int64(t.pns[i]) * 512
	if at+512 > int64(len(d.stream)) {
		return -1
	}
	page := d.stream[at : at+512]
	n := int(page[511])
	if n == 0 || 4*(n+1)+7*n > 511 {
		return -1
	}
	j := sort.Search(n, func(j int) bool { return int64(le.Uint32(page[4*j+4:])) > fc })
	if j >= n || int64(le.Uint32(page[4*j:])) > fc {
		return -1
	}
	// The run's entry: where its properties are in the page, in pairs of
	// bytes. They begin with their length and the style.
	off := 2 * int(page[4*(n+1)+7*j])
	if off == 0 || off+2 > 511 {
		return 0
	}
	return int(page[off+1])
}

func (d *Doc6) Len() int {
	if d.hasStored() {
		return 2
	}
	return 1
}

func (d *Doc6) Stored() int {
	if d.hasStored() {
		return 1
	}
	return -1
}

// hasStored reports whether the document has a stored part: what the
// file stores besides it (Config.HasStored), or a macro with a name or
// a description to give.
func (d *Doc6) hasStored() bool {
	if d.cfg.HasStored {
		return true
	}
	for _, m := range d.macros {
		if m.name != "" || m.desc != "" {
			return true
		}
	}
	return false
}

func (d *Doc6) Noun() string  { return "parts" }
func (d *Doc6) Begin()        {}
func (d *Doc6) Limited() bool { return false }

func (d *Doc6) Summary(tallies []*unit.Tally) []gofastcore.Warning {
	if len(d.unread) > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Unread: d.unread})
	}
	// The WordBasic macros: active content, whose code is not read.
	if len(d.macros) > 0 {
		t := &unit.Tally{Active: []gofastcore.Active{unit.Count(unit.ActiveWordBasic, len(d.macros))}, Unread: map[string]int{}}
		for _, m := range d.macros {
			if m.executeOnly {
				t.Unread[unit.UnreadWordBasicLocked]++
			} else {
				t.Unread[unit.UnreadWordBasic]++
			}
		}
		tallies = append(tallies[:len(tallies):len(tallies)], t)
	}
	// The DDE fields, said with the document's other active content, as
	// in Word 97 (Doc.Summary).
	programs := 0
	for _, t := range tallies {
		programs += t.Programs
	}
	if programs > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Active: []gofastcore.Active{unit.Count(unit.ActiveDDE, programs)}})
	}
	return charsCut(unit.Summarize(tallies, d.damaged), tallies)
}

// reader6 reads the stories of a document of this version.
type reader6 struct {
	d         *Doc6
	ctx       context.Context
	room      *gofastcore.TextBudget
	cut       bool
	cutTables []*gofastcore.Table // the tables the text limit was reached in (tableCuts)
	wrote     int                 // the characters given as text, in the paragraph or with the text removed (story)
	undecoded int
	cps       []int // the code pages of the characters undecoded counts
	unmapped  int   // characters of a symbol font that have no character in Unicode
	// cleaned is what cleaning counted in the text that is given
	// (go-fast-core's clean and blocktext): what a limit leaves out is
	// taken back, as in a Word 97 document (reader).
	cleaned clean.Counts
	// keepCounts and textCounts are a header's or a footer's, as
	// reader's are.
	keepCounts bool
	textCounts []textCount
	clamped    int
	charsCut   bool        // charsLoc cut a location: the part is looked through for them (charsCutIn)
	fields     []field6    // the fields being read, the innermost last
	deep       deepFields  // the fields nested past maxFieldDepth inside them
	lost       warn.Lost   // what the bounds on fields left out
	codeNotes  []fieldCode // the codes of the fields that ended in the paragraph being read
	external   int         // fields that bring in content from outside the document
	programs   int         // fields that run a program (DDE)
	buttons    int         // fields that run a macro (MACROBUTTON)
	scripts    int         // HYPERLINK fields whose address runs a script
	prints     int         // fields that send code to the printer (PRINT)
	// unnumbered counts the paragraphs the file says are numbered that
	// are given without a number (numberedDeclared6).
	unnumbered int
	seenFtn    int
	seenEdn    int
	inNote     bool
	bt         blocktext.Builder // the text of a paragraph that has hidden text
	joined     blocktext.Lines   // the paragraphs of a note being joined
	// The run of characters being read: the stream offsets it covers,
	// its changes, and whether a tracked change removed its text.
	runFrom, runTo int64
	runG           []byte
	runGone        bool
}

// field6 is a field being read: where its begin mark is, its code
// (bytes of the document's code page, or in a wide file UTF-8, its
// units decoded in that code page), and once its result begins, where
// the result leads if the field is a link.
type field6 struct {
	from   int64
	code   []byte
	cut    bool // the code was cut at maxFieldCode, and counted so
	result bool
	href   string
	// wrote is reader6.wrote where the field began: a field that ends
	// with it as it was has no result text.
	wrote int
}

// count counts a field that brings in content from outside the
// document, or runs something.
func (r *reader6) count(k fieldcode.Kind) {
	switch k {
	case fieldcode.External:
		r.external++
	case fieldcode.Active:
		r.programs++
	case fieldcode.Macro:
		r.buttons++
	case fieldcode.Control:
		// A CONTROL or HTMLCONTROL field shows an ActiveX control: the
		// control is its object, counted by its storage (embed.Controls),
		// not again by the field.
	case fieldcode.Print:
		r.prints++
	}
}

// inCode reports whether the code of a field is being read.
func (r *reader6) inCode() bool {
	if r.deep.code > 0 {
		return true
	}
	for i := range r.fields {
		if !r.fields[i].result {
			return true
		}
	}
	return false
}

// codeField returns the innermost field whose code is being read, or
// nil where that is a field nested past maxFieldDepth, whose code is not
// kept.
func (r *reader6) codeField() *field6 {
	if r.deep.code > 0 {
		return nil
	}
	for k := len(r.fields) - 1; k >= 0; k-- {
		if !r.fields[k].result {
			return &r.fields[k]
		}
	}
	return nil
}

// href returns where the link the text being read stands in leads: the
// result of the innermost HYPERLINK field it is in, or "".
func (r *reader6) href() string {
	for k := len(r.fields) - 1; k >= 0; k-- {
		if r.fields[k].href != "" {
			return r.fields[k].href
		}
	}
	return ""
}

// addCode adds a byte to the code of the innermost field whose code is
// being read (of one nested past maxFieldDepth, to what its type is read
// from). A code is cut at maxFieldCode, as Word 97's is, on the bytes the
// file stores; after holds the code given to it.
func (r *reader6) addCode(c byte) {
	f := r.codeField()
	switch {
	case f == nil:
		r.deep.add(c)
	case len(f.code) < maxFieldCode:
		f.code = append(f.code, c)
	case !f.cut:
		r.lost.Add(warn.CapFieldCode, 1)
		f.cut = true
	}
}

// endField ends the innermost field, which ends at cp (past its end
// mark). Its code, but a link's, which is where the link leads and so is
// no note, is a note after the paragraph, as a Word 97 field's is; and
// a field that brings in content from outside the document, or runs
// something, is counted. It returns the code of a field that has a note.
func (r *reader6) endField(cp int64) string {
	n := len(r.fields)
	f := r.fields[n-1]
	r.fields = r.fields[:n-1]
	if f.cut && r.d.wide {
		// The code is in UTF-8 already: no character is cut in two.
		for size := 1; len(f.code) > 0 && size == 1; f.code = f.code[:len(f.code)-1] {
			var c rune
			if c, size = utf8.DecodeLastRune(f.code); c != utf8.RuneError || size != 1 {
				break
			}
		}
	}
	text := r.d.decodeCode(f.code)
	code := clean.TrimSpace(text)
	if code == "" {
		return ""
	}
	if fieldcode.ScriptLink(code) {
		r.scripts++
	}
	if hyperlink([]byte(code)) != "" {
		return ""
	}
	r.count(fieldcode.KindOf(fieldcode.Type(code)))
	r.codeNotes = append(r.codeNotes, fieldCode{code: code, from: f.from, to: cp, cut: f.cut})
	return code
}

// symbolField6 gives the character of a SYMBOL field whose result holds
// no text, which is text where the field stands, as go-fast-rtf gives
// it: Word 6 and 95 write an inserted symbol as such a field, with no
// result. A byte the instruction names with no other reading (\a, or no
// switch) is in the document's code page, as its text is.
func (r *reader6) symbolField6(code string) string {
	text, cp, missed, ok := symbolFieldText(code, r.d.cp)
	if !ok {
		return ""
	}
	switch {
	case missed > 0 && cp > 0:
		r.undecodable(cp, missed)
	case missed > 0:
		r.unmapped += missed
	}
	return text
}

// marker gives a label's text as it is given, by go-fast-core's clean as
// every text: a code point from U+0080 to U+009F as its windows-1252
// character, with what that counted, for the caller to count where the
// label is given. Nearly every label is returned as it is.
func (r *reader6) marker(s string) (string, clean.Counts) {
	if !strings.ContainsFunc(s, func(c rune) bool { return c >= 0x80 && c <= 0x9F }) {
		return s, clean.Counts{}
	}
	return clean.StringCounts([]byte(s), clean.Verbatim)
}

// Read reads the part with the given index.
func (d *Doc6) Read(ctx context.Context, index int) *unit.Result {
	if index == d.Stored() {
		part := stored.NewPart(ctx, index+1)
		// The WordBasic macros first, each its name and, after a colon,
		// its description, as a document's variables are given: what is
		// known of a macro whose code is not read.
		for _, m := range d.macros {
			text, name := m.desc, part.Lost.Name(m.name)
			if name != "" {
				text = name
				if m.desc != "" {
					text += ": " + m.desc
				}
			}
			b := gofastcore.Block{Kind: gofastcore.KindParagraph, Text: text, Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredMacro}}
			if d.cfg.Stream != "" {
				// Its location: the bytes of its code, which is not
				// read, in the document's stream.
				b.Loc = gofastcore.Location{Path: d.cfg.Stream, Offset: m.at, Length: m.n}
			}
			if name != "" {
				b.Attrs[gofastcore.AttrName] = name
			}
			if !part.Add(b) {
				break
			}
			part.Lost.Cleaned(m.cleaned) // counted where the macro is given
		}
		if d.cfg.Stored != nil && !part.Full() {
			d.cfg.Stored(ctx, part)
		}
		limited := part.Finish()
		res := &unit.Result{Part: part.Part, Tally: unit.Tally{Damaged: part.Damaged, Limited: limited}}
		part.CountUnread(&res.Tally)
		return res
	}
	r := &reader6{d: d, ctx: ctx, room: gofastcore.TextBudgetFrom(ctx)}
	part := gofastcore.Part{Kind: gofastcore.PartBody, Number: index + 1}
	// The headers before the text and the footers after it, as in Word 97.
	headers, footers := r.headersFooters6()
	// The headers go into the array the text was read into, before it,
	// where it has room for them: not all of the text into a new one.
	part.Blocks = append(slices.Insert(r.story(0, d.ccpText), 0, headers...), footers...)
	if len(d.pieces) == 0 {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the document's text cannot be found")
	}
	if r.cut {
		cuts := tableCuts(part.Blocks, r.cutTables)
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.TextLimitMessage(cuts.Message("the document is cut off there")))
	}
	var lost warn.Lost
	lost.Merge(&d.lost)
	lost.Merge(&r.lost)
	// What cleaning counted in names and values is said with the text's.
	r.cleaned.Add(lost.TakeCleaned())
	limited := lost.Say(&part)
	if r.clamped > 0 {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnHeadingLevelClamped, strconv.Itoa(r.clamped)+" headings deeper than level 6 are given at level 6, with their level as an attribute")
	}
	if r.undecoded > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, r.undecodedMessage())
	}
	if r.unmapped > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.Unmapped(r.unmapped))
	}
	warn.Cleaned(part.Warn, r.cleaned, "")
	if len(part.Blocks) == 0 && !part.Has(gofastcore.WarnPartFailed) {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnPartNoText, "")
	}
	part.Finish()
	tally := unit.Tally{Limited: r.cut || limited, External: r.external, Programs: r.programs,
		Active: fieldActive(0, r.buttons, r.scripts, r.prints)}
	if r.charsCut {
		tally.CharsCut = charsCutIn(part.Blocks)
	}
	if r.unnumbered > 0 {
		tally.Unread = map[string]int{unit.UnreadNumbers6: r.unnumbered}
	}
	return &unit.Result{Part: part, Tally: tally}
}

// undecodable counts n characters the code page cp does not define.
func (r *reader6) undecodable(cp, n int) {
	if n <= 0 {
		return
	}
	r.undecoded += n
	r.addCP(cp)
}

func (r *reader6) addCP(cp int) {
	if !slices.Contains(r.cps, cp) {
		r.cps = append(r.cps, cp)
	}
}

// undecodedMessage says how many characters were undecoded, and in which
// code pages: a run's is its font's, and a document may have several.
func (r *reader6) undecodedMessage() string {
	cps := slices.Sorted(slices.Values(r.cps))
	if len(cps) == 1 {
		return strconv.Itoa(r.undecoded) + " characters in code page " + strconv.Itoa(cps[0]) + ", which it does not define or which is not known here, are U+FFFD"
	}
	pages := make([]string, len(cps))
	for i, cp := range cps {
		pages[i] = strconv.Itoa(cp)
	}
	return strconv.Itoa(r.undecoded) + " characters in code pages " + strings.Join(pages, ", ") + ", which do not define them or which are not known here, are U+FFFD"
}

// find returns the piece that holds the character cp, or nil.
func (d *Doc6) find(cp int64) *piece {
	i := sort.Search(len(d.pieces), func(i int) bool { return d.pieces[i].end() > cp })
	if i < len(d.pieces) && d.pieces[i].cp <= cp {
		return &d.pieces[i]
	}
	return nil
}

// story reads the characters from cp up to limit into blocks.
func (r *reader6) story(cp, limit int64) []gofastcore.Block {
	d := r.d
	var out []gofastcore.Block
	var tbl *tableBuilder
	var pending []gofastcore.Block
	// The paragraph being read, and what tracked changes removed of it.
	txt, gone := chars6{wide: d.wide}, chars6{wide: d.wide}
	put := func(c uint16) {
		r.wrote++
		if r.runGone {
			gone.put(c, r.runG, "")
		} else {
			txt.put(c, r.runG, r.href())
		}
	}
	// after returns what follows the paragraph whose characters are cp0
	// up to end: the text removed from it, as a note, and its notes.
	after := func(cp0, end int64, style *props6) []gofastcore.Block {
		var out []gofastcore.Block
		if gone.any() {
			before := r.cleaned
			text, spans, display := r.text6(&gone, style)
			gone.reset()
			switch {
			case text == "":
			case !r.room.Take(gofastcore.BlockCost + len(text)):
				r.cleaned = before
			default:
				// Its place: the paragraph's characters, as in Word 97.
				out = append(out, gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Spans: spans, Display: display,
					Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteDeletion},
					Loc:   r.loc(cp0, end+1-cp0)})
			}
		}
		// The codes of the fields that ended in it.
		for _, fc := range r.codeNotes {
			// The bound is on the code as it is given, as in Word 97:
			// decoding and cleaning can make it longer than it was read.
			code, n, over := warn.CleanBounded([]byte(fc.code), clean.Prose, maxFieldCode)
			if over > 0 && !fc.cut {
				r.lost.Add(warn.CapFieldCode, 1)
			}
			if code == "" || r.room.Take(gofastcore.BlockCost+len(code)) {
				r.cleaned.Add(n)
			} else {
				code = ""
			}
			if code != "" {
				out = append(out, gofastcore.Block{Kind: gofastcore.KindNote, Text: code,
					Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteField, gofastcore.AttrStored: gofastcore.StoredFieldCode},
					Loc:   r.loc(fc.from, max(fc.to-fc.from, 1))})
			}
		}
		r.codeNotes = r.codeNotes[:0]
		out = append(out, r.notes(cp0, end)...)
		if !r.inNote {
			out = append(out, r.comments6(cp0, end)...)
		}
		return out
	}
	var code chars6 // the code of the field being read, as the text is gathered
	code.wide = d.wide
	var start = cp    // where it began
	lastCell := false // the paragraph before ended a cell
	var num count6    // the numbers of the story's numbered lists
	broken := false   // the text before ended at a page break, inside its paragraph
	// numbered counts the paragraph whose text ends with the mark b at
	// the stream offset fc, w bytes wide, and returns its number's label,
	// or "". A page break inside a paragraph (where the run of its
	// properties goes on, as it does not past a section's mark) does not
	// end it: the text after it is the rest of the paragraph, which is
	// counted once, and an empty text before it is none. A paragraph of
	// a note, a comment or a header or footer has no number. One the
	// file says is numbered and that has none is counted as such
	// (unnumbered); the mark that ends a table's row is no paragraph.
	numbered := func(fc, w int64, b byte, text string, inCell bool) string {
		g, end := d.papxRun6(fc)
		inside := b == chPage && end != fc+w
		if inside && text == "" {
			return ""
		}
		rest := broken
		broken = inside
		if rest {
			return ""
		}
		marker := ""
		if !r.inNote {
			marker, _ = num.para(d, g, text != "" && !inCell)
		}
		if marker == "" && !ttp6(g) && d.numberedDeclared6(g, d.istd(fc)) {
			r.unnumbered++
		}
		return marker
	}
	flush := func() {
		if tbl != nil {
			if len(tbl.cur) > 0 || tbl.any {
				tbl.row(r.room, r.cut, nil, false, false)
			}
			r.cut = r.cut || tbl.cut
			r.cleaned = warn.Less(r.cleaned, tbl.leftOut(len(tbl.rows)).cleaned)
			if b, ok := tbl.block6(r); ok {
				out = append(out, b)
			}
			tbl = nil
		}
		out = append(out, pending...)
		pending = nil
	}
	var p *piece // the piece of the last character, looked for again only past it
	for n := 0; cp < limit && !r.cut; n++ {
		if n&4095 == 4095 && r.ctx.Err() != nil {
			break
		}
		if p == nil || cp < p.cp || cp >= p.end() {
			if p = d.find(cp); p == nil {
				break
			}
		}
		fc := p.fcOf(cp)
		// b is the character, or for one past ASCII in a wide file, 0 and
		// the unit in u (otherwise -1).
		var b byte
		u := -1
		if !d.wide {
			b = d.stream[fc]
		} else if c := d.unit6(p, fc); c < utf8.RuneSelf {
			b = byte(c)
		} else {
			u = int(c)
		}
		cp++
		if d.marks && (fc < r.runFrom || fc >= r.runTo) {
			g, from, to, ok := d.chpx6(fc)
			if !ok {
				g, from, to = nil, fc, fc+1
			}
			r.runG, r.runFrom, r.runTo, r.runGone = g, from, to, removed6(g)
		}
		if u >= 0 {
			// Text, or of a field's code, decoded in the document's code
			// page as a code of bytes is.
			if r.inCode() {
				code.put(uint16(u), nil, "")
				var one chars6
				one.wide = true
				one.put(uint16(u), nil, "")
				for _, c := range []byte(d.decodeWith(coding6{cp: d.cp}, one.raw, nil, nil)) {
					r.addCode(c)
				}
			} else {
				put(uint16(u))
			}
			continue
		}
		switch {
		case b == chFieldBeg:
			if len(r.fields) < maxFieldDepth && r.deep.n == 0 {
				r.fields = append(r.fields, field6{from: cp - 1, wrote: r.wrote})
			} else {
				r.lost.Add(warn.CapFieldDepth, 1)
				r.count(r.deep.begin(true, false))
			}
			continue
		case b == chFieldSep:
			if r.deep.n > 0 {
				r.count(r.deep.sep())
			} else if n := len(r.fields); n > 0 && !r.fields[n-1].result {
				// Its result follows: a link's leads where its code says.
				f := &r.fields[n-1]
				f.result = true
				if text := d.decodeCode(f.code); text != "" {
					f.href = hyperlink([]byte(text))
				}
			}
			continue
		case b == chFieldEnd:
			if r.deep.n > 0 {
				r.count(r.deep.end())
			} else if n := len(r.fields); n > 0 {
				wrote := r.fields[n-1].wrote
				if code := r.endField(cp); r.wrote == wrote && !r.inCode() && fieldcode.Type(code) == "SYMBOL" {
					// A SYMBOL field with no result text: its
					// character, where the field stands, with what is
					// said of the run its end mark is in.
					if text := r.symbolField6(code); text != "" {
						r.wrote++
						if r.runGone {
							gone.putText(text, r.runG, "")
						} else {
							txt.putText(text, r.runG, r.href())
						}
					}
				}
			}
			if !r.inCode() {
				code.reset()
			}
			continue
		case r.inCode() && b != chPara && b != chCell && b != chPage:
			// A field's code is not text of the paragraph. It is kept
			// until the field ends, in case it does not.
			if b >= 0x20 || b == chTab {
				code.put(uint16(b), nil, "")
				r.addCode(b)
			}
			continue
		case b == chPara || b == chCell || b == chPage:
		case b == chLine:
			put('\n')
			continue
		case b == chTab:
			put('\t')
			continue
		case b == chNBHyphen || b == chOptional:
			put(uint16(b)) // a hyphen that does not break, an optional one: U+2011, U+00AD (hyphens6)
			continue
		case b < 0x20:
			continue // a mark of something read elsewhere, or of nothing that is text
		default:
			put(uint16(b))
			continue
		}
		// The paragraph ends here. A field whose code is still being read
		// does not end: a mark that begins a field and is followed by no
		// other is no field, and what came after it is text.
		if r.inCode() {
			r.fields = r.fields[:0]
			r.deep.reset()
			code.each(put)
		}
		code.reset()
		end := cp - 1
		// What the paragraph's style says of hidden text, which its runs
		// change.
		var style props6
		if d.marks {
			if istd := d.istd(fc); istd >= 0 && istd < len(d.styles) {
				style = d.styles[istd].props
			}
		}
		before := r.cleaned
		text, spans, display := r.text6(&txt, &style)
		txt.reset()
		if b == chCell {
			// A cell ends; a cell mark straight after another ends the
			// row.
			if tbl == nil {
				tbl = &tableBuilder{}
			}
			tbl.place(start, cp)
			numbered(fc, p.width(), b, text, true)
			cell := r.cellText6(fc, text)
			room := cell == "" || r.room.Take(len(cell))
			if !room {
				r.cleaned = before
			}
			tbl.count(warn.Less(r.cleaned, before), nil)
			if lastCell && cell == "" {
				// The mark that ends the row: hidden, it hides the row.
				tbl.row(r.room, r.cut, nil, false, d.marks && d.hidden6(r.runG, &style))
				r.cut = r.cut || tbl.cut
				lastCell = false
			} else {
				tbl.text(cell, room, display)
				tbl.cell()
				lastCell = true
			}
			pending = append(pending, after(start, end, &style)...)
			start = cp
			continue
		}
		lastCell = false
		if tbl != nil && len(tbl.cur) > 0 {
			// A paragraph inside a cell.
			tbl.place(start, cp)
			numbered(fc, p.width(), b, text, true)
			cell := r.cellText6(fc, text)
			room := cell == "" || r.room.Take(len(cell))
			if !room {
				r.cleaned = before
			}
			tbl.count(warn.Less(r.cleaned, before), nil)
			tbl.text(cell, room, display)
			pending = append(pending, after(start, end, &style)...)
			start = cp
			continue
		}
		counts := warn.Less(r.cleaned, before)
		flush()
		marker := numbered(fc, p.width(), b, text, false)
		if text != "" {
			if !r.room.Take(gofastcore.BlockCost + len(text)) {
				r.cut = true
				r.cleaned = warn.Less(r.cleaned, counts) // the paragraph is not given
				break
			}
			if r.keepCounts && counts != (clean.Counts{}) {
				r.textCounts = append(r.textCounts, textCount{text: text, n: counts})
			}
			// Its characters, the mark that ends it included.
			blk := gofastcore.Block{Kind: gofastcore.KindParagraph, Text: text, Spans: spans, Display: display,
				Loc: r.loc(start, cp-start)}
			// A paragraph of a numbered list: its number; of a list of
			// bullets: its bullet; of an outline level or a numbered
			// list whose label is text alone: that text (word6list.go).
			textMark := ""
			var n clean.Counts // what cleaning the label counted
			if marker != "" {
				marker, n = r.marker(marker)
				blk.Kind, blk.Ordered, blk.Level, blk.Marker = gofastcore.KindListItem, true, 1, marker
			} else if mark, ok := d.bullet6(d.papx6(fc)); ok && !r.inNote {
				blk.Kind, blk.Level = gofastcore.KindListItem, 1
				blk.Marker, n = r.marker(mark)
			} else if mark, ok := d.textLabel6(d.papx6(fc), d.istd(fc)); ok && !r.inNote {
				mark, n = r.marker(mark)
				blk.Kind, blk.Level, blk.Marker = gofastcore.KindListItem, 1, mark
				textMark = mark
			}
			// The built-in styles 1 to 9 are the headings.
			if p := d.find(end); p != nil && !r.inNote {
				if istd := d.istd(p.fcOf(end)); istd >= 0 && istd < len(d.sti) {
					if sti := d.sti[istd]; sti >= 1 && sti <= 9 {
						// A numbered heading keeps its number, or its
						// label of text.
						blk.Kind, blk.Level, blk.Marker, blk.Ordered = gofastcore.KindHeading, uint8(sti), marker+textMark, false
						if blk.Level > 6 {
							blk.Attrs = map[string]string{gofastcore.AttrLevel: strconv.Itoa(int(blk.Level))}
							blk.Level = 6
							r.clamped++
						}
					}
				}
			}
			if blk.Marker != "" {
				r.cleaned.Add(n) // counted where the label is given
			}
			out = append(out, blk)
		}
		out = append(out, after(start, end, &style)...)
		start = cp
	}
	// Text after the last paragraph mark: a paragraph of the characters
	// read, then what follows it, as after a paragraph's mark.
	if (txt.any() || gone.any()) && !r.cut {
		cleaned := r.cleaned
		text, spans, display := r.text6(&txt, &props6{})
		counts := warn.Less(r.cleaned, cleaned)
		flush()
		if text != "" && r.room.Take(gofastcore.BlockCost+len(text)) {
			out = append(out, gofastcore.Block{Kind: gofastcore.KindParagraph, Text: text, Spans: spans, Display: display,
				Loc: r.loc(start, cp-start)})
			if r.keepCounts && counts != (clean.Counts{}) {
				r.textCounts = append(r.textCounts, textCount{text: text, n: counts})
			}
		} else if text != "" {
			r.cleaned = warn.Less(r.cleaned, counts) // the paragraph is not given
		}
		out = append(out, after(start, cp-1, &props6{})...)
	}
	flush()
	return out
}

// notes returns the footnotes and endnotes referred to in the paragraph
// whose characters are cp0 up to end.
func (r *reader6) notes(cp0, end int64) []gofastcore.Block {
	if r.inNote {
		return nil
	}
	d := r.d
	var out []gofastcore.Block
	note := func(n *notes, base, length int64, seen *int, roman bool) {
		from, to := n.between(cp0, end+1)
		for i := from; i < to && i+1 < len(n.text); i++ {
			lo, hi := base+n.text[i], base+n.text[i+1]
			if hi > base+length || hi <= lo {
				continue
			}
			marker := ""
			if n.auto[i] {
				*seen++
				marker = strconv.Itoa(*seen)
				if roman {
					marker = strings.ToLower(numbering.FormatNumber(*seen, "lowerRoman"))
				}
			}
			c := &reader6{d: d, ctx: r.ctx, room: r.room, inNote: true}
			// The note's paragraphs are the lines of one block, with
			// what the file declares of them (blocktext.Lines).
			text, spans, display, beside := joinLines(&r.joined, c.story(lo, hi))
			r.merge(c)
			if text != "" {
				// Its place: its story's characters, as a Word 97 note's.
				out = append(out, gofastcore.Block{Kind: gofastcore.KindFootnote, Text: text, Spans: spans, Display: display, Marker: marker,
					Loc: r.loc(lo, hi-lo)})
			}
			out = append(out, beside...)
		}
	}
	note(&d.ftn, d.ccpText, d.ccpFtn, &r.seenFtn, false)
	note(&d.edn, d.ccpText+d.ccpFtn+d.ccpHdd+d.ccpAtn, d.ccpEdn, &r.seenEdn, true)
	return out
}

// block6 makes the block of a table of a document of this version: its
// rows, each with the cells it has.
func (t *tableBuilder) block6(r *reader6) (gofastcore.Block, bool) {
	cols := 0
	any := false
	for _, row := range t.rows {
		cols = max(cols, len(row.cells))
		for _, c := range row.cells {
			any = any || c != ""
		}
	}
	if !any || cols == 0 {
		if !t.cut {
			// No table is given: it has no block or grid to take room.
			r.room.Return(t.fit.Taken)
		}
		return gofastcore.Block{}, false
	}
	rows := len(t.rows)
	tbl := &gofastcore.Table{Rows: make([][]string, rows)}
	var declared gofastcore.Display
	for i := 0; i < rows; i++ {
		tbl.Rows[i] = make([]string, cols)
		copy(tbl.Rows[i], t.rows[i].cells)
		// A cell is text without parts: it is declared hidden as a whole
		// when any of its text is, unless its whole row says so.
		for k, d := range t.rows[i].hidden {
			if d != 0 && k < cols && tbl.Rows[i][k] != "" && !t.rows[i].gone {
				tbl.Display = append(tbl.Display, gofastcore.DisplayCells{Row: i, Col: k, RowSpan: 1, ColSpan: 1, Display: d})
				declared |= d
			}
		}
	}
	b := gofastcore.Block{Kind: gofastcore.KindTable, Table: tbl, Display: t.hideRows(tbl, declared)}
	if t.placed {
		b.Loc = r.loc(t.from, max(t.end()-t.from, 1))
		t.rowLocs(tbl)
		r.charsCut = r.charsCut || t.charsCut
	}
	if t.cut {
		r.cutTables = append(r.cutTables, tbl)
	}
	if r.keepCounts {
		r.textCounts = t.keep(r.textCounts, tbl)
	}
	return b, true
}

// unit6 returns the character at the stream offset fc of the piece p of
// a wide file: a unit of two bytes, or of a piece of bytes, the byte.
func (d *Doc6) unit6(p *piece, fc int64) uint16 {
	if p.narrow {
		return uint16(d.stream[fc])
	}
	if fc+2 > int64(len(d.stream)) {
		return 0 // past the stream, which the piece does not reach (readPieces)
	}
	return le.Uint16(d.stream[fc:])
}
