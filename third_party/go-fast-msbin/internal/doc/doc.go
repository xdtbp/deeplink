package doc

import (
	"context"
	"sort"
	"strconv"
	"sync"
	"unicode/utf16"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/numbering"
	"github.com/go-fast-docs/go-fast-core/picture"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/media"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Config is what the caller gives beyond the streams.
type Config struct {
	// Data returns the Data stream, which holds what is too large for the
	// other two: long lists of properties, pictures. It is asked for when
	// it is first needed.
	Data func() []byte
	// Stored reads into the stored part what the file stores besides what
	// this reader finds (the source of its macros), or is nil.
	Stored    func(ctx context.Context, part *stored.Part)
	HasStored bool
	// Stream is the path of the document's main stream in the compound
	// file (WordDocument), which a WordBasic macro of a Word 6 or 95
	// template records the location of its code by.
	Stream string
	// Equation reads the equation the embedded object with the given
	// number holds into its linear form, and counts the characters
	// Unicode has nothing for. ok is false for an object that holds no
	// equation that can be read.
	Equation func(id uint32) (text string, unmapped int, ok bool)
	// Chart reads the Microsoft Graph chart of the embedded object with
	// the given number into its blocks (a table with the role chart and
	// its captions); ok is false where it is none or cannot be read.
	Chart func(ctx context.Context, id uint32) (blocks []gofastcore.Block, cut, ok bool)
	// LinkedObject reports whether the embedded object with the given
	// number is a link to a file outside, which is counted as one where
	// the embedded objects are.
	LinkedObject func(id uint32) bool
	// ObjectChild returns the number among the document's children, from
	// 1, of the embedded object with the given number, once the body is
	// read; ok is false for one that is no child (a link, an equation or
	// chart read in place). The picture an object shows names it
	// (gofastcore.AttrChild).
	ObjectChild func(id uint32) (n int, ok bool)
	// ObjectReads reports whether the embedded object with the given number
	// is a file that Options.Child can be expected to read
	// (Options.ReadsChild): the text drawn in the picture of it is then in
	// that child, and is not given twice. over says that the decode budget of
	// ctx ran out.
	ObjectReads func(ctx context.Context, id uint32) (reads, over bool)
}

// Doc is a Word document opened for reading: what its text is made of
// (the pieces, the property pages, the styles, the lists, the notes) is
// read when it is opened, and does not change after.
type Doc struct {
	lost     warn.Lost // what the bounds left out of what the document's parts share
	f        *fib
	stream   []byte // the WordDocument stream
	table    []byte // the table stream
	data     []byte // the Data stream, once asked for
	dataOnce sync.Once
	opts     *gofastcore.Options
	cfg      Config
	pics     media.Pictures
	// store is what the names of the pictures of the document's store begin
	// with, before their numbers.
	store string

	txt      text
	prcs     [][]byte // property modifiers of pieces, for a file saved fast
	papxBins bins
	chpxBins bins
	styles   *styleSheet
	fonts    []string
	symbols  []symbol.Font // of each font, if it is a symbol font
	lists    *numbering.Lists
	// levelLid is the language each level of a list states for its
	// number, for the levels that state one, and listWords says a level
	// numbers in a format that is a language's words (labelLanguage).
	levelLid  map[*numbering.Level]uint16
	listWords bool
	// levelCleaned is what cleaning the label of a list's level did
	// (readLevel), for the levels it did anything to: the control
	// characters left out, and the code points from U+0080 to U+009F
	// read as windows-1252 characters or replaced by U+FFFD. It is
	// counted for each label given that is written from the level.
	levelCleaned map[*numbering.Level]clean.Counts
	// The stories after the main text begin where the one before ends.
	ftnAt, hddAt, atnAt, ednAt int64

	ftn, edn  notes
	atn       notes
	atnAuthor []uint16 // of each comment, its author's number
	atnDate   []uint32 // of each comment, when it was made, where the file says (Word 2002 on): a DTTM, read by noteDate
	authors   []string // of comments
	revisers  []string // of tracked changes
	hdd       []int64  // where each header and footer begins, in its story
	bookmarks map[int64]string
	// fields is where each field of every story begins (its 0x13 mark),
	// by its place in the whole text, and the type the file stores for
	// it there, in order of place.
	fields    []fieldType
	drawing   *drawing
	variables []variable
	glossary  *glossary // a template's AutoText (glossary.go)

	// titlePage says, for each section, whether it has a different first
	// page (sprmSFTitlePage); nil where the section table cannot be read.
	titlePage []bool
	// facing says the document has different headers and footers on odd
	// and even pages (the Dop's fFacingPages); facingKnown, that the Dop
	// could be read.
	facing, facingKnown bool
	// notePr is how the document numbers its footnotes and endnotes;
	// sectStarts, where each section begins in the main text, and
	// sectNotes, what each says of it.
	notePr     [2]notePr
	sectStarts []int64
	sectNotes  [][2]notePr

	damaged []string
}

// notes is the footnotes, the endnotes or the comments of a document:
// where each is referred to in the main text, and where its text is in
// its own story.
type notes struct {
	refs []int64
	auto []bool  // the reference is numbered by the program
	text []int64 // one more than notes
}

// dataStream returns the Data stream.
func (d *Doc) dataStream() []byte {
	d.dataOnce.Do(func() {
		if d.cfg.Data != nil {
			d.data = d.cfg.Data()
		}
	})
	return d.data
}

// plc reads the character positions of a PLC whose elements are size
// bytes each: n+1 positions, then n elements.
func plc(b []byte, size int) (cps []int64, data []byte) {
	if len(b) < 4 {
		return nil, nil
	}
	n := (len(b) - 4) / (4 + size)
	cps = make([]int64, n+1)
	for i := range cps {
		cps[i] = int64(le.Uint32(b[4*i:]))
	}
	return cps, b[4*(n+1):]
}

// maxNotes bounds the footnotes, endnotes and comments of a document, its
// sections, and the names of its comments' authors.
const maxNotes = warn.MaxNotes

// Open reads what a document's text is made of from its WordDocument
// stream and its table stream. It does not fail: a document whose
// structures cannot be read gives a part that says so.
func Open(f *fib, stream, table []byte, opts *gofastcore.Options, cfg Config) *Doc {
	d := &Doc{f: f, stream: stream, table: table, opts: opts, cfg: cfg}
	d.txt.stream = stream
	var damaged bool
	d.txt.pieces, d.prcs, damaged = readPieces(f.part(table, fcClx), int64(len(stream)), false)
	if damaged || len(d.txt.pieces) == 0 {
		d.damaged = append(d.damaged, "the piece table")
	}
	d.papxBins = readBins(f.part(table, fcPlcfBtePapx))
	d.chpxBins = readBins(f.part(table, fcPlcfBteChpx))
	d.styles = readStyles(f.part(table, fcStshf))
	d.fonts = readFonts(f.part(table, fcSttbfFfn))
	d.symbols = make([]symbol.Font, len(d.fonts))
	for i, name := range d.fonts {
		d.symbols[i] = symbol.ByName(name)
	}
	var afterLists []byte
	if fcPlfLst < len(f.fc) {
		if end := int64(f.fc[fcPlfLst]) + int64(f.lcb[fcPlfLst]); f.lcb[fcPlfLst] > 0 && end <= int64(len(table)) {
			afterLists = table[end:]
		}
	}
	d.lists = d.readLists(f.part(table, fcPlfLst), afterLists, f.part(table, fcPlfLfo))

	d.ftnAt = f.ccpText
	d.hddAt = d.ftnAt + f.ccpFtn
	d.atnAt = d.hddAt + f.ccpHdd
	d.ednAt = d.atnAt + f.ccpAtn

	note := func(ref, txt, size int) notes {
		var n notes
		var data []byte
		n.refs, data = plc(f.part(table, ref), size)
		if len(n.refs) > 0 {
			n.refs = n.refs[:len(n.refs)-1]
		}
		if len(n.refs) > maxNotes {
			d.lost.Add(warn.CapNotes, int64(len(n.refs)-maxNotes))
			n.refs = n.refs[:maxNotes]
		}
		n.auto = make([]bool, len(n.refs))
		for i := range n.auto {
			n.auto[i] = size != 2 || 2*i+2 > len(data) || le.Uint16(data[2*i:]) != 0
		}
		n.text, _ = plc(f.part(table, txt), 0)
		return n
	}
	d.ftn = note(fcPlcffndRef, fcPlcffndTxt, 2)
	d.edn = note(fcPlcfendRef, fcPlcfendTxt, 2)
	// A comment's reference holds its author's initials and number
	// ([MS-DOC] 2.9.11, ATRDPre10: thirty bytes).
	{
		var data []byte
		d.atn.refs, data = plc(f.part(table, fcPlcfandRef), 30)
		if len(d.atn.refs) > 0 {
			d.atn.refs = d.atn.refs[:len(d.atn.refs)-1]
		}
		if len(d.atn.refs) > maxNotes {
			d.lost.Add(warn.CapNotes, int64(len(d.atn.refs)-maxNotes))
			d.atn.refs = d.atn.refs[:maxNotes]
		}
		d.atnAuthor = make([]uint16, len(d.atn.refs))
		for i := range d.atnAuthor {
			if 30*i+22 <= len(data) {
				d.atnAuthor[i] = le.Uint16(data[30*i+20:])
			}
		}
		d.atn.text, _ = plc(f.part(table, fcPlcfandTxt), 0)
		// When each was made: Word 2002 and later keep an ATRDPost10 for
		// each, in the same order, which begins with its DTTM.
		if extra := f.part(table, fcAtrdExtra); len(extra) >= 18 {
			d.atnDate = make([]uint32, len(d.atn.refs))
			for i := range d.atnDate {
				if 18*i+4 <= len(extra) {
					d.atnDate[i] = le.Uint32(extra[18*i:])
				}
			}
		}
	}
	var pastAuthors int
	d.authors, pastAuthors = xsts(f.part(table, fcGrpXstAtnOwner))
	d.lost.Add(warn.CapAuthors, int64(pastAuthors))
	d.revisers = sttb(f.part(table, fcSttbfRMark))
	d.hdd, _ = plc(f.part(table, fcPlcfHdd), 0)
	d.fields = d.readFieldTypes()
	var pastSections int
	d.titlePage, d.sectStarts, d.sectNotes, pastSections = readSections(f.part(table, fcPlcfSed), stream)
	d.lost.Add(warn.CapSections, int64(pastSections))
	if dop := f.part(table, fcDop); len(dop) > 0 {
		d.facing, d.facingKnown = dop[0]&1 != 0, true
	}
	d.notePr = readNotePr(f.part(table, fcDop), f.nFib)

	d.drawing = d.readDrawing()
	var past int
	d.variables, past = readVariables(f.part(table, fcStwUser), f.at(fcStwUser))
	d.lost.Add(warn.CapVariables, int64(past))

	// Bookmarks: their names, and where each begins. Their table counts
	// them in two bytes (sttb): no bound leaves one out.
	names := sttb(f.part(table, fcSttbfBkmk))
	starts, _ := plc(f.part(table, fcPlcfBkf), 4)
	d.bookmarks = map[int64]string{}
	for i, name := range names {
		if i >= len(starts) {
			break
		}
		if _, taken := d.bookmarks[starts[i]]; !taken && name != "" {
			d.bookmarks[starts[i]] = name
		}
	}
	return d
}

// fieldType is the type number a .doc file stores where a field begins.
type fieldType struct {
	cp  int64
	flt byte
}

// maxFieldTypes bounds the field types kept; a field past it is known by
// the first word of its instruction.
const maxFieldTypes = 1 << 20

// readFieldTypes reads the field tables of the stories (Plcfld, [MS-DOC]
// 2.8.25): of each field character, a Fld (2.9.88), whose second byte,
// for the mark that begins a field (0x13), is the type the field was
// last parsed as (flt, 2.9.90). That number does not depend on the
// language of the instruction. The places of each table are in its own
// story; they are made places in the whole text.
func (d *Doc) readFieldTypes() []fieldType {
	f := d.f
	txbx := d.ednAt + f.ccpEdn
	stories := [...]struct {
		fc int
		at int64
	}{
		{fcPlcfFldMom, 0}, {fcPlcfFldFtn, d.ftnAt}, {fcPlcfFldHdr, d.hddAt}, {fcPlcfFldAtn, d.atnAt},
		{fcPlcfFldEdn, d.ednAt}, {fcPlcfFldTxbx, txbx}, {fcPlcfFldHdrTxbx, txbx + f.ccpTxbx},
	}
	var out []fieldType
	sorted := true
	for _, s := range stories {
		cps, data := plc(f.part(d.table, s.fc), 2)
		for i := 0; i+1 < len(cps) && 2*i+1 < len(data) && len(out) < maxFieldTypes; i++ {
			if data[2*i]&0x1F != 0x13 {
				continue
			}
			t := fieldType{s.at + cps[i], data[2*i+1]}
			if n := len(out); n > 0 && out[n-1].cp >= t.cp {
				sorted = false
			}
			out = append(out, t)
		}
	}
	if !sorted {
		sort.SliceStable(out, func(i, j int) bool { return out[i].cp < out[j].cp })
	}
	return out
}

// fieldType returns the type number the file stores for the field that
// begins at cp, if it stores one.
func (d *Doc) fieldType(cp int64) (byte, bool) {
	i := sort.Search(len(d.fields), func(i int) bool { return d.fields[i].cp >= cp })
	if i < len(d.fields) && d.fields[i].cp == cp {
		return d.fields[i].flt, true
	}
	return 0, false
}

// The changes to a section that are read ([MS-DOC] 2.6.4).
const (
	sprmSFTitlePage = 0x300A // the section has a different first page
	sprmSRncFtn     = 0x303C // when footnote numbering restarts (Rnc)
	sprmSRncEdn     = 0x303E // when endnote numbering restarts
	sprmSNFtn       = 0x503F // the first footnote number
	sprmSNfcFtnRef  = 0x5040 // the number format of footnotes (MSONFC)
	sprmSNEdn       = 0x5041 // the first endnote number
	sprmSNfcEdnRef  = 0x5042 // the number format of endnotes
)

// Rnc: when the numbering of notes restarts ([MS-DOC] 2.9.229).
const (
	rncUnset   int8 = -1 // the section does not say
	rncCont    int8 = 0  // it goes on from the section before
	rncRstSect int8 = 1  // it restarts in each section
	rncRstPage int8 = 2  // on each page: there are no pages here, so the count goes on
)

// notePr is how the notes of one kind (footnotes, endnotes) are
// numbered: their format, the first number, when the count restarts. A
// zero format or start, or rncUnset, says nothing.
type notePr struct {
	format  string
	start   int
	restart int8
}

// readNotePr reads how the document numbers its footnotes [0] and
// endnotes [1]: for files of Word 97 and 2000 (nFib up to 0x00D9), from
// the Dop's rncFtn and nFtn (in its third and fourth bytes), rncEdn and
// nEdn (at byte 52) and Dop97's nfcFtnRef and nfcEdnRef (at bytes 492
// and 494; [MS-DOC] 2.7.2, 2.7.4); later versions keep them in the
// sections, and the defaults hold here: footnotes in Arabic numerals,
// endnotes in lower-case Roman, from 1, continuously, as go-fast-ooxml's
// defaults.
func readNotePr(dop []byte, nFib uint16) (pr [2]notePr) {
	pr[0] = notePr{format: "decimal", start: 1, restart: rncCont}
	pr[1] = notePr{format: "lowerRoman", start: 1, restart: rncCont}
	if nFib > 0x00D9 {
		return pr
	}
	read := func(k int, at int) {
		if at+2 <= len(dop) {
			v := le.Uint16(dop[at:])
			pr[k].restart = int8(v & 3)
			if n := int(v >> 2); n > 0 {
				pr[k].start = n
			}
		}
	}
	read(0, 2)
	read(1, 52)
	if len(dop) >= 496 {
		pr[0].format = numbering.FormatOfCode(int(le.Uint16(dop[492:])))
		pr[1].format = numbering.FormatOfCode(int(le.Uint16(dop[494:])))
	}
	return pr
}

// readSections reads the section table (PlcfSed, [MS-DOC] 2.8.26): for
// each section, a Sed of twelve bytes whose fcSepx says where its
// properties are in the WordDocument stream (a Sepx: their length in two
// bytes, then the properties), or is -1 where it has none. It returns
// whether each section has a different first page, where each begins,
// and how each numbers its footnotes [0] and endnotes [1], where it says;
// and how many sections past maxNotes it did not read.
func readSections(b, stream []byte) (title []bool, starts []int64, notes [][2]notePr, past int) {
	cps, data := plc(b, 12)
	if len(cps) < 2 {
		return nil, nil, nil, 0
	}
	n := min(len(cps)-1, len(data)/12)
	n, past = min(n, maxNotes), max(n-maxNotes, 0)
	out := make([]bool, n)
	starts = cps[:n]
	notes = make([][2]notePr, n)
	for i := range notes {
		notes[i] = [2]notePr{{restart: rncUnset}, {restart: rncUnset}}
	}
	for i := range out {
		at := int64(int32(le.Uint32(data[12*i+2:])))
		if at < 0 || at+2 > int64(len(stream)) {
			continue
		}
		size := int64(int16(le.Uint16(stream[at:])))
		if size <= 0 {
			continue
		}
		end := min(at+2+size, int64(len(stream)))
		eachSprm(stream[at+2:end], func(op uint16, arg []byte) bool {
			switch {
			case op == sprmSFTitlePage && len(arg) > 0:
				out[i] = arg[0] != 0
			case op == sprmSRncFtn && len(arg) > 0:
				notes[i][0].restart = int8(arg[0] & 3)
			case op == sprmSRncEdn && len(arg) > 0:
				notes[i][1].restart = int8(arg[0] & 3)
			case op == sprmSNFtn && len(arg) >= 2:
				notes[i][0].start = int(le.Uint16(arg))
			case op == sprmSNEdn && len(arg) >= 2:
				notes[i][1].start = int(le.Uint16(arg))
			case op == sprmSNfcFtnRef && len(arg) >= 2:
				notes[i][0].format = numbering.FormatOfCode(int(le.Uint16(arg)))
			case op == sprmSNfcEdnRef && len(arg) >= 2:
				notes[i][1].format = numbering.FormatOfCode(int(le.Uint16(arg)))
			}
			return true
		})
	}
	return out, starts, notes, past
}

// effectiveNotes returns how notes of a kind (0 footnotes, 1 endnotes)
// are numbered in a section: what it says over what the document says.
func (d *Doc) effectiveNotes(kind, section int) notePr {
	pr := d.notePr[kind]
	if section < len(d.sectNotes) {
		own := d.sectNotes[section][kind]
		if own.format != "" {
			pr.format = own.format
		}
		if own.start != 0 {
			pr.start = own.start
		}
		if own.restart != rncUnset {
			pr.restart = own.restart
		}
	}
	return pr
}

// sectionOf returns the section a character of the main text is in.
func (d *Doc) sectionOf(cp int64) int {
	i := sort.Search(len(d.sectStarts), func(i int) bool { return d.sectStarts[i] > cp }) - 1
	return max(i, 0)
}

// switchedOff reports whether the header or footer story with the given
// index among the stories of headers (counting the six that are the
// lines above notes) is one the document's own settings switch off: an
// even-page one where the document does not have different odd and even
// pages, a first-page one where no section that uses it has a different
// first page. A section uses its own story or, where that is empty, the
// one of the same kind of the section before it ([MS-DOC] 2.3.3). A story
// of no section, or one whose sections cannot be read, is not switched
// off.
func (d *Doc) switchedOff(index int) bool {
	if index < 6 || len(d.titlePage) == 0 {
		return false
	}
	section, kind := (index-6)/6, (index-6)%6
	if section >= len(d.titlePage) {
		return false
	}
	switch kind {
	case 0, 2: // the header and the footer of even pages
		return d.facingKnown && !d.facing
	case 4, 5: // the header and the footer of the first page
		for s := section; s < len(d.titlePage); s++ {
			if s > section && !d.emptyStory(6+6*s+kind) {
				break // a section with a story of its own, and those after it
			}
			if d.titlePage[s] {
				return false
			}
		}
		return true
	}
	return false
}

// emptyStory reports whether the header or footer story with the given
// index is empty: it begins where the next begins, or is not there.
func (d *Doc) emptyStory(index int) bool {
	return index+1 >= len(d.hdd) || d.hdd[index+1] <= d.hdd[index]
}

// sttb reads a table of strings (STTB, [MS-DOC] 2.2.4) of UTF-16 strings:
// a mark of that, a count, the length of the data beside each string, and
// the strings, each a count of characters and the characters. The count
// is two bytes (that of a table of bookmarks, 2.9.279, or of the authors
// of tracked changes): it reads 0xFFFF strings at most, and needs no
// bound of its own.
func sttb(b []byte) []string {
	if len(b) < 6 || le.Uint16(b) != 0xFFFF {
		return nil
	}
	count, extra := int(le.Uint16(b[2:])), int(le.Uint16(b[4:]))
	b = b[6:]
	var out []string
	for i := 0; i < count && len(b) >= 2; i++ {
		n := int(le.Uint16(b))
		b = b[2:]
		if 2*n > len(b) {
			break
		}
		out = append(out, wide(b[:2*n]))
		b = b[2*n:]
		if extra > len(b) {
			break
		}
		b = b[extra:]
	}
	return out
}

// xsts reads strings that follow one another, each a count of characters
// and the characters: the authors of comments. It reads maxNotes of them
// at most, and returns how many more there are.
func xsts(b []byte) (out []string, past int) {
	for len(b) >= 2 {
		n := int(le.Uint16(b))
		b = b[2:]
		if 2*n > len(b) {
			break
		}
		if len(out) < maxNotes {
			out = append(out, wide(b[:2*n]))
		} else {
			past++
		}
		b = b[2*n:]
	}
	return out, past
}

func wide(b []byte) string {
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = le.Uint16(b[2*i:])
	}
	return string(utf16.Decode(u))
}

// Len returns the number of parts: the body, and the stored part if
// there is one.
func (d *Doc) Len() int {
	if d.Stored() >= 0 {
		return 2
	}
	return 1
}

// Stored returns the index of the stored part, or -1.
func (d *Doc) Stored() int {
	if d.cfg.HasStored || len(d.variables) > 0 || d.glossary != nil {
		return 1
	}
	return -1
}

// variable is a document variable: a name and a value a program stored
// in the document for its fields and macros.
type variable struct {
	name, value string
	// at and n are the bytes of its value in the table stream, with the
	// count before them: of its name, where it has no value.
	at, n int64
}

// maxVariables bounds the document variables read.
const maxVariables = warn.MaxVariables

// readVariables reads the document variables (StwUser, [MS-DOC] 2.9.298):
// a table of their names, each with four bytes beside it, and then their
// values in the same order, each a count of characters and the
// characters. The table starts at offset base of the table stream.
func readVariables(b []byte, base int64) (vars []variable, past int) {
	if len(b) < 6 || le.Uint16(b) != 0xFFFF {
		return nil, 0
	}
	count, extra := int(le.Uint16(b[2:])), int(le.Uint16(b[4:]))
	whole := len(b)
	b = b[6:]
	var out []variable
	// The names, then the values in the same order: the names past the
	// bound are passed over, to come to the values.
	for i := 0; i < count && len(b) >= 2; i++ {
		n := int(le.Uint16(b))
		b = b[2:]
		if 2*n+extra > len(b) {
			return nil, 0
		}
		if len(out) < maxVariables {
			out = append(out, variable{name: wide(b[:2*n]), at: base + int64(whole-len(b)) - 2, n: int64(2 + 2*n)})
		} else {
			past++
		}
		b = b[2*n+extra:]
	}
	for i := range out {
		if len(b) < 2 {
			break
		}
		n := int(le.Uint16(b))
		b = b[2:]
		if 2*n > len(b) {
			break
		}
		out[i].value = wide(b[:2*n])
		out[i].at, out[i].n = base+int64(whole-len(b))-2, int64(2+2*n)
		b = b[2*n:]
	}
	return out, past
}

// Noun names the parts of a Word document.
func (d *Doc) Noun() string { return "parts" }

// Begin starts a pass over the document.
func (d *Doc) Begin() {}

// Limited reports whether a limit cut short what the parts share.
func (d *Doc) Limited() bool { return false }

// Read reads the part with the given index.
func (d *Doc) Read(ctx context.Context, index int) *unit.Result {
	if index == d.Stored() {
		part := stored.NewPart(ctx, index+1)
		for _, v := range d.variables {
			name, n := clean.StringCounts([]byte(v.name), clean.Prose)
			value, valueCounts := clean.StringCounts([]byte(v.value), clean.Prose)
			name = part.Lost.Name(name)
			if name == "" {
				continue
			}
			// Its location: the bytes of its value in the table stream.
			if !part.Add(gofastcore.Block{Kind: gofastcore.KindParagraph, Text: name + ": " + value,
				Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredDocumentVariable, gofastcore.AttrName: name},
				Loc:   gofastcore.Location{Path: d.f.table, Offset: v.at, Length: v.n}}) {
				break
			}
			// Counted where the variable is given.
			n.Add(valueCounts)
			part.Lost.Cleaned(n)
		}
		var tally unit.Tally
		var marks *picture.Marks // of the pictures of the AutoText, the only ones here
		if d.glossary != nil && !part.Full() {
			// The AutoText after the variables, as go-fast-ooxml gives a
			// .dotx file's building blocks.
			r := d.glossary.read(ctx, part)
			tally.Unread, tally.External, tally.Programs, tally.Drawings = r.unread, r.external, r.programs, r.drawn
			if r.budget {
				part.Spent()
			}
			marks = &d.glossary.d.pics.Marks
			if r.charsCut {
				tally.CharsCut = charsCutIn(part.Blocks)
			}
			tally.Active = fieldActive(r.macros, r.buttons, r.scripts, r.prints)
			if r.unmapped > 0 {
				part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.Unmapped(r.unmapped))
			}
		}
		if d.cfg.Stored != nil {
			d.cfg.Stored(ctx, part)
		}
		tally.Limited = part.Finish()
		tally.Damaged = part.Damaged
		part.CountUnread(&tally)
		return &unit.Result{Part: part.Part, Marks: marks, Tally: tally}
	}
	r := &reader{d: d, ctx: ctx, room: gofastcore.TextBudgetFrom(ctx)}
	r.papx, r.chpx = d.papxBins, d.chpxBins // each reading has its own place in the pages
	part := gofastcore.Part{Kind: gofastcore.PartBody, Number: index + 1}
	part.Blocks = r.body()
	if len(d.txt.pieces) == 0 {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the document's text cannot be found: its piece table cannot be read")
	}
	if r.cut {
		cuts := tableCuts(part.Blocks, r.cutTables)
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.TextLimitMessage(cuts.Message("the document is cut off there")))
	}
	if r.budget {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.DecodeLimitMessage("pictures from there on are named and not read"))
	}
	limited := r.cut || r.budget
	r.lost.Merge(&d.lost)
	// What cleaning counted in names and values, and in the labels of
	// the lists' levels, is said with the text's.
	r.cleaned.Add(r.lost.TakeCleaned())
	if r.lost.Say(&part) {
		limited = true
	}
	if r.clamped > 0 {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnHeadingLevelClamped, strconv.Itoa(r.clamped)+" headings deeper than level 6 are given at level 6, with their level as an attribute")
	}
	if r.tracked {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnTextTrackedChanges, "the document has tracked changes; inserted text is in the text, and deleted text is given as notes")
	}
	if r.keptDates > 0 {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnInputRepaired, keptDatesMessage(r.keptDates))
	}
	if r.unmapped > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.Unmapped(r.unmapped))
	}
	if r.unmappedEq > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.UnmappedEquation(r.unmappedEq))
	}
	warn.Cleaned(part.Warn, r.cleaned, "")
	// Worded by core, the same in every library.
	if msg := r.unknownFormats.Message(); msg != "" {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextNumberingFormatUnknown, msg)
	}
	// The pictures of embedded objects name the objects' documents.
	for i := range part.Blocks {
		b := &part.Blocks[i]
		v, ok := b.Attrs[objectAttr]
		if !ok {
			continue
		}
		delete(b.Attrs, objectAttr)
		if id, err := strconv.ParseUint(v, 10, 32); err == nil && d.cfg.ObjectChild != nil {
			if n, ok := d.cfg.ObjectChild(uint32(id)); ok {
				b.Attrs[gofastcore.AttrChild] = strconv.Itoa(n)
			}
		}
		if len(b.Attrs) == 0 {
			b.Attrs = nil
		}
	}
	hasText, hasImage := false, r.sawImage
	for i := range part.Blocks {
		if part.Blocks[i].Kind == gofastcore.KindImage {
			hasImage = true
		} else if !unit.OfPicture(&part.Blocks[i]) {
			hasText = true // a picture's alternative text stands for the picture (sawImage)
		}
	}
	if !hasText && !part.Has(gofastcore.WarnPartFailed) {
		if hasImage {
			part.Warn(gofastcore.SeverityWarning, gofastcore.WarnPartImageOnly, "")
		} else {
			part.Warn(gofastcore.SeverityInfo, gofastcore.WarnPartNoText, "")
		}
	}
	part.Finish()
	tally := unit.Tally{Limited: limited, Unread: r.unread, Drawings: r.drawn,
		External: r.external + d.linkedShapes(r.included), Programs: r.programs}
	if r.charsCut {
		tally.CharsCut = charsCutIn(part.Blocks)
	}
	tally.Active = fieldActive(r.macros, r.buttons, r.scripts, r.prints)
	return &unit.Result{Part: part, Marks: &d.pics.Marks, Tally: tally}
}

// linkedShapes counts the shapes of the drawings whose pictures are
// linked to files outside the document, less those that stand in the
// result of an INCLUDEPICTURE field (included, by the place of their
// anchors), which are counted with the field.
func (d *Doc) linkedShapes(included map[int64]bool) int {
	dr := d.drawing
	if dr == nil || dr.linked == 0 {
		return 0
	}
	n := dr.linked
	seen := map[uint32]bool{}
	skip := func(anchors []int64, spids []uint32) {
		for i, cp := range anchors {
			if sh := dr.shapes[spids[i]]; sh != nil && sh.linked && included[cp] && !seen[spids[i]] {
				seen[spids[i]] = true
				n--
			}
		}
	}
	skip(dr.anchors, dr.spids)
	skip(dr.hdrAnchors, dr.hdrSpids)
	return n
}

// Summary turns what was found while the document was read into warnings
// about it.
func (d *Doc) Summary(tallies []*unit.Tally) []gofastcore.Warning {
	// The DDE fields, said with the document's other active content.
	programs := 0
	for _, t := range tallies {
		programs += t.Programs
	}
	if programs > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Active: []gofastcore.Active{unit.Count(unit.ActiveDDE, programs)}})
	}
	return charsCut(unit.Summarize(tallies, d.damaged), tallies)
}

// OpenStreams reads the file information block and opens the document.
// The error is for a WordDocument stream too short to hold one.
func OpenStreams(stream []byte, table func(name string) []byte, opts *gofastcore.Options, cfg Config) (*Doc, error) {
	f, err := readFIB(stream)
	if err != nil {
		return nil, err
	}
	d := Open(f, stream, table(f.table), opts, cfg)
	d.glossary = openGlossary(f, stream, table, opts, cfg)
	return d, nil
}

// between returns the notes referred to at character positions from lo up
// to hi, as indexes into refs.
func (n *notes) between(lo, hi int64) (from, to int) {
	from = sort.Search(len(n.refs), func(i int) bool { return n.refs[i] >= lo })
	to = sort.Search(len(n.refs), func(i int) bool { return n.refs[i] >= hi })
	return from, to
}

// name is clean.Label for a name the file gives, counting what cleaning
// it did.
func (r *reader) name(s string) string {
	return clean.Label(r.prose(s))
}
