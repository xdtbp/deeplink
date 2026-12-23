package doc

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/blocktext"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/fieldcode"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/numbering"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// The characters that mean something other than themselves ([MS-DOC]
// 2.4.1 and after).
const (
	chPicture  = 0x01 // a picture or an object, where the run is special
	chNoteRef  = 0x02 // the number of a footnote or endnote, where special
	chAtnRef   = 0x05 // the mark of a comment, where special
	chCell     = 0x07 // the end of a table cell, or of a row
	chShape    = 0x08 // a drawn object, where special
	chTab      = 0x09
	chLine     = 0x0B // a line break inside a paragraph
	chPage     = 0x0C // a page break, or the end of a section
	chPara     = 0x0D
	chFieldBeg = 0x13 // where special: a field begins, its code follows
	chFieldSep = 0x14 // its result follows
	chFieldEnd = 0x15
	chNBHyphen = 0x1E
	chOptional = 0x1F // a hyphen shown only at the end of a line
	chSymbol   = 0x28 // where special and the run names a symbol: that symbol
)

// attrs is what a span says of its text.
type attrs struct {
	style   gofastcore.Style
	href    string
	display gofastcore.Display
}

// field is a field being read: its code, and once the code has ended,
// where its result leads if it is a link.
type field struct {
	from     int64 // the character position of its begin mark
	code     []byte
	cut      bool // the code was cut at maxFieldCode, and counted so
	inResult bool
	href     string
	equation bool // the field of an embedded equation that was read: its result, a picture, is left out
	// object is the number of the embedded object whose field it is
	// (hasObject): its result's picture names the object's document.
	object    uint32
	hasObject bool
	chart     bool // the field of an embedded Microsoft Graph chart that was read: its picture is left out too
	// flt is the type number the file stores where the field begins, if
	// it is one [MS-DOC] lists (typed); the field is known by it in any
	// language its instruction is written in.
	flt   byte
	typed bool
	// include says the field is an INCLUDEPICTURE field: a picture in
	// its result is the picture it brings in, counted with the field.
	include bool
	// linkedObject says the mark before its result names an embedded
	// object that is a link to a file outside, which is counted as such.
	linkedObject bool
	// ffdata is where the data of a form field is in the Data stream
	// (hasFF), named by a character 0x01 of its code.
	ffdata uint32
	hasFF  bool
	high   rune // the first half of a surrogate pair of its code
	// wrote is reader.wrote where the field began: a field that ends
	// with it as it was has no result text.
	wrote int
}

// addCode adds a character to the field's code: every character, a pair
// of surrogates as the one it stands for, as a paragraph's text keeps
// them (reader.put); a half of a pair alone is U+FFFD. A code is cut at
// maxFieldCode bytes.
func (f *field) addCode(u rune, lost *warn.Lost) {
	switch {
	case u >= 0xD800 && u < 0xDC00:
		f.flushHigh(lost)
		f.high = u
		return
	case u >= 0xDC00 && u < 0xE000:
		if f.high == 0 {
			u = utf8.RuneError
		} else {
			u = utf16.DecodeRune(f.high, u)
			f.high = 0
		}
	default:
		f.flushHigh(lost)
	}
	f.put(u, lost)
}

// flushHigh gives the first half of a surrogate pair that no second half
// followed as U+FFFD.
func (f *field) flushHigh(lost *warn.Lost) {
	if f.high != 0 {
		f.high = 0
		f.put(utf8.RuneError, lost)
	}
}

func (f *field) put(u rune, lost *warn.Lost) {
	switch {
	case f.cut:
	case len(f.code)+utf8.RuneLen(u) > maxFieldCode:
		lost.Add(warn.CapFieldCode, 1)
		f.cut = true
	default:
		f.code = utf8.AppendRune(f.code, u)
	}
}

// Bounds on fields.
const (
	maxFieldDepth = 64
	maxFieldCode  = 1 << 16
)

// deletion is text a tracked change removed.
// deletion is text a tracked change removed. It is built as a
// paragraph's text is, so that the note of it keeps what its runs say:
// their formatting and links, and what the file hides of it.
type deletion struct {
	text []byte // what has been read and not yet given to bt
	bt   blocktext.Builder
	cur  attrs
	span blocktext.Span // the span open for cur
	open bool
	by   uint16
	when uint32
	high rune // the first half of a surrogate pair
}

// put adds a character to the text removed: a pair of surrogates as the
// one character it stands for, and a half of a pair alone as U+FFFD, as
// the text of a paragraph (reader.put).
func (d *deletion) put(u rune) {
	switch {
	case u >= 0xD800 && u < 0xDC00:
		d.flushHigh()
		d.high = u
		return
	case u >= 0xDC00 && u < 0xE000:
		if d.high == 0 {
			u = utf8.RuneError
		} else {
			u = utf16.DecodeRune(d.high, u)
			d.high = 0
		}
	default:
		d.flushHigh()
	}
	d.text = utf8.AppendRune(d.text, u)
}

func (d *deletion) flushHigh() {
	if d.high != 0 {
		d.high = 0
		d.text = utf8.AppendRune(d.text, utf8.RuneError)
	}
}

// attr says what the characters that follow are.
func (d *deletion) attr(a attrs) {
	if a == d.cur {
		return
	}
	d.close()
	d.cur = a
	if a != (attrs{}) {
		d.span, d.open = d.bt.Open(gofastcore.Span{Style: a.style, Href: a.href, Display: a.display}), true
	}
}

// close gives bt the text read and ends the span that is open.
func (d *deletion) close() {
	d.flushHigh()
	if len(d.text) > 0 {
		d.bt.Append(d.text, blocktext.Keep)
		d.text = d.text[:0]
	}
	if d.open {
		d.bt.Close(d.span)
		d.open = false
	}
}

// inlinePic is a picture in the line of a paragraph: where it is in the
// Data stream, and whether the text it stands in is hidden.
type inlinePic struct {
	object  string // the number of the object whose field it is the result of, or ""
	at      uint32
	hidden  bool
	include bool   // it is in the result of an INCLUDEPICTURE field
	href    string // where the link it stands in leads (a HYPERLINK field's result)
}

// reader reads the stories of a document into blocks.
type reader struct {
	d    *Doc
	ctx  context.Context
	room *gofastcore.TextBudget
	papx bins
	chpx bins
	num  *numbering.Counter
	// unknownFormats counts, for the reader of a body or of the building
	// blocks, the numbers of the labels given (of list items, headings
	// and notes) that were written in decimal because the numbering does
	// not know their format, for text.numbering_format_unknown: num
	// counts those of every label it writes (its Unknown, which the
	// readers of the stories inside share with it), and a label that is
	// then not given has its numbers taken back (labelGiven).
	unknownFormats numbering.UnknownFormats
	root           *reader // the reader of the body, for one that reads a note
	// hdr says it reads a story of a header or footer, whose shapes are
	// those of the drawing of the headers.
	hdr bool

	// The paragraphs being joined into one block: the lines of a note or
	// a comment, a run of paragraphs of code.
	joined blocktext.Lines

	equations  map[uint32]*equation // those read, by the number of their object
	charts     []gofastcore.Block   // the blocks of charts read in the paragraph, to follow it
	eqBytes    int                  // the bytes of equations in the paragraph being read
	unmappedEq int                  // characters of equations that Unicode has nothing for

	lost warn.Lost
	cut  bool
	// wrote counts the characters given as text, in the paragraph or
	// with the text a tracked change removed, where a field is being
	// read (run): a field whose result leaves it as it was has no result
	// text.
	wrote int
	// cutTables is the tables the text limit was reached in, which keep
	// the rows read whole before it (tableCuts).
	cutTables []*gofastcore.Table
	clamped   int
	charsCut  bool // charsLoc cut a location: the part is looked through for them (charsCutIn)
	tracked   bool
	unmapped  int
	// cleaned counts what cleaning did to the text read: the control
	// characters removed, and the code points from U+0080 to U+009F read
	// as windows-1252 characters or replaced by U+FFFD (go-fast-core's
	// clean and blocktext). It counts the text that is given: a paragraph
	// is counted as it is read, and what a limit leaves out (a paragraph,
	// the rows of a table past its cut, a note) is taken back.
	cleaned clean.Counts
	// mark is cleaned as it was before the paragraph being read, and
	// beside what of cleaned is of the blocks that stand beside the
	// paragraphs (after): the rest is the story's text (lines).
	mark, beside clean.Counts
	// textCounts, where keepCounts is set (in a header or footer, and in
	// its text boxes), is what cleaning counted in each block of text it
	// counted anything in: a text several headers have is given once, and
	// counted once (headersFooters).
	keepCounts bool
	textCounts []textCount
	// labelCleaned is what cleaning counted in the text of the label
	// that label returned last, counted in cleaned until labelNotGiven
	// takes it back.
	labelCleaned clean.Counts
	// keptDates counts the notes of comments and tracked deletions whose
	// date is not a date that can be read, kept as written in their
	// Attrs["date"] (noteDate).
	keptDates int
	unread    map[string]int
	// external counts what refers to files outside the document (fields
	// that bring in a file, linked pictures); programs, fields that run
	// a program (DDE); macros, the form fields that run a macro;
	// buttons, fields that run a macro (MACROBUTTON); scripts, HYPERLINK
	// fields whose address runs a script; prints, fields that send code
	// to the printer (PRINT).
	external, programs, macros, buttons, scripts, prints int
	// included holds, at the root, the places of the shapes that stand
	// in the result of an INCLUDEPICTURE field.
	included map[int64]bool

	// The paragraph being read.
	buf      []byte            // characters gathered, not yet handed to bt
	bt       blocktext.Builder // the text of the paragraph being read
	cur      attrs
	span     blocktext.Span // the span open for cur
	spanOpen bool
	high     rune // the first half of a surrogate pair
	dels     []deletion
	fields   []field
	deep     deepFields  // the fields nested past maxFieldDepth inside them
	codes    []fieldCode // the codes of the fields that ended in it
	inCell   bool        // it is in a table cell: its text is charged with the table
	// merged says the paragraph is in a cell merged into the one above
	// it, whose list items Word neither numbers nor shows a label for.
	merged bool

	// The properties of the run read last, by what they were made from.
	lastStyle *style
	lastGrp   *byte
	lastLen   int
	lastPrm   uint16
	lastChp   chp
	prm0      [3]byte // the single change of a piece, as modifier gives it

	// The numbering of notes (noteNumber): the last number given of each
	// kind, the section it was in, and whether the count has begun.
	noteValue, noteSect [2]int
	noteInit            [2]bool

	pics    []inlinePic  // pictures in the line of the paragraph being read
	hid     [][2]int64   // the runs of hidden text of the paragraph being read: from, and up to
	boxDone map[int]bool // the text boxes given
	// hdrBoxDone, at the root, the text boxes of the headers given.
	hdrBoxDone map[int]bool
	sawImage   bool // the document has pictures that were not asked for
	budget     bool // the limit on decoded bytes was reached
	// drawn is what there is to say of the drawings of Windows shown, at the
	// root; nil for nothing.
	drawn *metafile.Remarks
}

// body reads the main text, with the headers before it and the footers
// after.
func (r *reader) body() []gofastcore.Block {
	r.num = &numbering.Counter{Unknown: &r.unknownFormats}
	headers, footers := r.headersFooters()
	// The headers go into the array the text was read into, before it,
	// where it has room for them: not all of the text into a new one.
	out := slices.Insert(r.story(0, r.d.f.ccpText), 0, headers...)
	// The text boxes that no shape anchored in the text holds: after the
	// text.
	if dr := r.d.drawing; dr != nil {
		for i := 0; i+1 < len(dr.boxes) && !r.cut; i++ {
			lo, hi, ok := r.d.boxStory(i, false)
			if r.boxDone[i] || !ok {
				continue
			}
			c := r.child()
			blocks := c.story(lo, hi)
			r.merge(c)
			if dr.boxHidden[i] {
				// The text box of a hidden shape: all of each block of it
				// is hidden.
				for k := range blocks {
					blocks[k].SetDisplayWhole(gofastcore.DisplayHidden)
				}
			}
			out = append(out, blocks...)
		}
		r.unanchoredHeaderBoxes()
	}
	return append(out, footers...)
}

// unanchoredHeaderBoxes counts the text boxes of the headers' story that
// no shape of a header or footer given holds and that have text: what
// story they are in is known, not which header or footer, or which
// section's, and they are not given (unit.UnreadHeaderTextBoxes). Each
// is read to know whether it has text, by a reader of its own that takes
// nothing of the text's budget.
func (r *reader) unanchoredHeaderBoxes() {
	dr := r.d.drawing
	n := 0
	for i := 0; i+1 < len(dr.hdrBoxes) && i < maxShapes && r.ctx.Err() == nil; i++ {
		lo, hi, ok := r.d.boxStory(i, true)
		if r.hdrBoxDone[i] || !ok {
			continue
		}
		// A root of its own: what it finds is not the document's.
		c := &reader{d: r.d, ctx: r.ctx, papx: r.papx, chpx: r.chpx, num: &numbering.Counter{}}
		for _, b := range c.story(lo, hi) {
			if b.Text != "" || b.Table != nil {
				n++
				break
			}
		}
		if c.budget {
			r.note("budget") // a limit that was reached is the document's
		}
	}
	if n > 0 {
		if r.unread == nil {
			r.unread = map[string]int{}
		}
		r.unread[unit.UnreadHeaderTextBoxes] += n
	}
}

// child returns a reader for a story inside the one r reads: a note's
// text, a header.
func (r *reader) child() *reader {
	root := r
	if r.root != nil {
		root = r.root
	}
	return &reader{d: r.d, ctx: r.ctx, room: r.room, papx: r.papx, chpx: r.chpx, num: r.num, root: root}
}

// loc is the Location of the n characters from cp (charsLoc), noting
// that it cut one.
func (r *reader) loc(cp, n int64) gofastcore.Location {
	loc, cut := charsLoc(cp, n)
	r.charsCut = r.charsCut || cut
	return loc
}

// merge adds what a child found to its root.
func (r *reader) merge(c *reader) {
	r.cut = r.cut || c.cut
	r.cutTables = append(r.cutTables, c.cutTables...)
	r.clamped += c.clamped
	r.charsCut = r.charsCut || c.charsCut
	r.tracked = r.tracked || c.tracked
	r.unmapped += c.unmapped
	r.unmappedEq += c.unmappedEq
	for kind, n := range c.unread {
		if r.unread == nil {
			r.unread = map[string]int{}
		}
		r.unread[kind] += n
	}
	r.cleaned.Add(c.cleaned)
	if r.keepCounts {
		r.textCounts = append(r.textCounts, c.textCounts...)
	}
	r.keptDates += c.keptDates
	r.external += c.external
	r.programs += c.programs
	r.macros += c.macros
	r.buttons += c.buttons
	r.scripts += c.scripts
	r.prints += c.prints
	r.lost.Merge(&c.lost)
}

// textCount is what cleaning counted in a block of a header or footer:
// a table, or a paragraph with the text.
type textCount struct {
	text  string
	table *gofastcore.Table
	n     clean.Counts
}

// takeCounts returns the counts of the block b, a text given before, and
// removes them from counts: zero where cleaning counted nothing in it.
func takeCounts(counts *[]textCount, b *gofastcore.Block) (n clean.Counts) {
	for i := range *counts {
		if c := &(*counts)[i]; c.table == b.Table && (c.table != nil || c.text == b.Text) {
			n = c.n
			*counts = slices.Delete(*counts, i, i+1)
			break
		}
	}
	return n
}

// lines reads a story as the text of one block: its paragraphs on lines
// of their own, with their spans and what the file declares of them, and
// a table among them written as lines (blocktext.Lines). A paragraph
// hidden whole is hidden with its line break. What is not the story's
// text is returned beside it, to follow the block: the text its tracked
// changes removed, the codes of its fields, its pictures. n is what
// cleaning counted in the text, counted already: the caller takes it
// back if there is no room for the block.
func (r *reader) lines(from, to int64) (text string, spans []gofastcore.Span, display gofastcore.Display, beside []gofastcore.Block, n clean.Counts) {
	c := r.child()
	blocks := c.story(from, to)
	r.merge(c)
	text, spans, display, beside = joinLines(&r.joined, blocks)
	return text, spans, display, beside, warn.Less(c.cleaned, c.beside)
}

// cellText is the text a paragraph gives a table cell: a list item's
// label in front of its text, as go-fast-ooxml writes a cell's
// paragraphs (flatten).
func cellText(b *gofastcore.Block) string {
	if b.Marker != "" && b.Kind != gofastcore.KindFootnote {
		if b.Text == "" {
			return b.Marker // a list item with no text: its label alone
		}
		return b.Marker + " " + b.Text
	}
	return b.Text
}

// joinLines joins blocks into the text of one, and returns beside it
// those that are not text of it.
func joinLines(l *blocktext.Lines, blocks []gofastcore.Block) (text string, spans []gofastcore.Span, display gofastcore.Display, beside []gofastcore.Block) {
	for i := range blocks {
		b := &blocks[i]
		switch {
		case b.Kind == gofastcore.KindNote || b.Kind == gofastcore.KindImage:
			beside = append(beside, *b)
		case b.Table != nil:
			l.AddTable(b.Table, b.DisplayWhole())
		case b.Marker != "" && b.Kind != gofastcore.KindFootnote:
			// A list item's line keeps its label, as go-fast-ooxml keeps
			// it; a note's number is its own.
			l.Add(b.Marker, b.Text, b.Spans, b.DisplayWhole())
		default:
			l.Add("", b.Text, b.Spans, b.DisplayWhole())
		}
	}
	text, spans, display = l.Finish()
	return text, spans, display, beside
}

// headersFooters reads the headers and footers, each once however many
// sections have it ([MS-DOC] 2.3.4): after six stories that are the lines
// above footnotes, each section has six: the header of even pages, of odd
// pages, the footers of both, and the header and footer of its first
// page.
//
// A story the document's own settings switch off (Doc.switchedOff) is
// declared hidden, all its blocks, as go-fast-ooxml declares a header or
// footer part that no section shows. A header or footer is given once
// for each text it has: where the same text is in a story that is shown
// and in one that is switched off, it is shown, and is not hidden. A
// picture, and a note, is given each time a story has it, as
// go-fast-ooxml and go-fast-odf give theirs.
func (r *reader) headersFooters() (headers, footers []gofastcore.Block) {
	hdd := r.d.hdd
	// The text blocks given, by kind and text: which list each is in,
	// where, and whether a story that is shown has it.
	type given struct {
		header bool
		at     int
		shown  bool
	}
	seen := map[string]*given{}
	for i := 6; i+1 < len(hdd); i++ {
		from, to := r.d.hddAt+hdd[i], r.d.hddAt+hdd[i+1]
		if to <= from || to > r.d.hddAt+r.d.f.ccpHdd {
			continue
		}
		kind := gofastcore.KindHeader
		if k := (i - 6) % 6; k == 2 || k == 3 || k == 5 {
			kind = gofastcore.KindFooter
		}
		off := r.d.switchedOff(i)
		c := r.child()
		c.hdr, c.keepCounts = true, true
		// add gives the block b, made of the block from of the story.
		add := func(b, from gofastcore.Block) {
			if b.Kind == gofastcore.KindNote || b.Kind == gofastcore.KindImage {
				// The code of a field of a header is a note of its own,
				// and a picture, in the line of the text or anchored in
				// it, a picture: where it stands among the header's
				// blocks, with its description and what is declared of
				// it, each time a story has it, as go-fast-ooxml gives
				// those of a header part and go-fast-odf and go-fast-rtf
				// those of their headers.
				if off {
					b.SetDisplayWhole(gofastcore.DisplayHidden)
				}
				if kind == gofastcore.KindHeader {
					headers = append(headers, b)
				} else {
					footers = append(footers, b)
				}
				return
			}
			if b.Text == "" {
				return
			}
			key := kind.String() + "\x00" + b.Text
			if g := seen[key]; g != nil {
				g.shown = g.shown || !off
				c.cleaned = warn.Less(c.cleaned, takeCounts(&c.textCounts, &from))
				return
			}
			b.Kind, b.Level, b.Marker, b.Ordered, b.Attrs = kind, 0, "", false, nil
			if kind == gofastcore.KindHeader {
				seen[key] = &given{header: true, at: len(headers), shown: !off}
				headers = append(headers, b)
			} else {
				seen[key] = &given{at: len(footers), shown: !off}
				footers = append(footers, b)
			}
		}
		for _, b := range c.story(from, to) {
			if b.Kind != gofastcore.KindTable {
				add(b, b)
				continue
			}
			// A table in a header is one block of the header: its rows on
			// lines and its cells parted by tabs, as it reads across the
			// page (blocktext.Lines.AddTable, which every go-fast library
			// uses). A cell declared hidden is a span of that text.
			r.joined.AddTable(b.Table, b.DisplayWhole())
			text, spans, display := r.joined.Finish()
			add(gofastcore.Block{Kind: kind, Text: text, Spans: spans, Display: display, Loc: b.Loc}, b)
		}
		r.merge(c)
	}
	// A text that no story shown has is switched off.
	for _, g := range seen {
		switch {
		case g.shown:
		case g.header:
			headers[g.at].SetDisplayWhole(gofastcore.DisplayHidden)
		default:
			footers[g.at].SetDisplayWhole(gofastcore.DisplayHidden)
		}
	}
	return headers, footers
}

// paraEnd finds the character that ends the paragraph beginning at cp:
// its position, and the character. Where the story ends first, the
// position is limit and the character zero.
func (r *reader) paraEnd(cp, limit int64) (int64, uint16) {
	t := &r.d.txt
	for i := t.find(cp); i >= 0 && i < len(t.pieces) && cp < limit; i++ {
		p := &t.pieces[i]
		if cp < p.cp {
			cp = p.cp // a gap between pieces
		}
		if cp >= limit {
			break
		}
		end := min(p.end(), limit)
		if p.narrow {
			b := t.stream[p.fcOf(cp):p.fcOf(end)]
			for k, c := range b {
				if c == chPara || c == chCell || c == chPage {
					return cp + int64(k), uint16(c)
				}
			}
		} else {
			b := t.stream[p.fcOf(cp):p.fcOf(end)]
			for k := 0; k+1 < len(b); k += 2 {
				if b[k+1] == 0 && (b[k] == chPara || b[k] == chCell || b[k] == chPage) {
					return cp + int64(k/2), uint16(b[k])
				}
			}
		}
		cp = end
	}
	return limit, 0
}

// paraProps returns the properties of the paragraph that the character at
// cp ends, and its style.
func (r *reader) paraProps(cp int64) (pap, *style) {
	t := &r.d.txt
	p := pap{outline: 9}
	i := t.find(cp)
	if i < 0 {
		return p, nil
	}
	pc := &t.pieces[i]
	istd, grpprl := r.papx.papx(t.stream, pc.fcOf(cp))
	st := r.d.styles.get(istd)
	if st != nil {
		p = st.pap
		p.table = nil
	}
	// Changes too long for a page of properties are in the Data stream,
	// and the page says where ([MS-DOC] 2.6.2, sprmPHugePapx).
	eachSprm(grpprl, func(op uint16, arg []byte) bool {
		if op == sprmPHugePapx || op == sprmPHugePapx2 {
			data := r.d.dataStream()
			if at := int64(le.Uint32(arg)); at+2 <= int64(len(data)) {
				if n := int64(le.Uint16(data[at:])); at+2+n <= int64(len(data)) {
					grpprl = data[at+2 : at+2+n]
				}
			}
			return false
		}
		return true
	})
	p.apply(grpprl)
	if prc := r.modifier(pc.prm); prc != nil {
		p.apply(prc)
	}
	return p, st
}

// modifier returns the changes a piece of a file saved fast adds to the
// properties of its text: a list of them the piece names (a Prm1), or a
// single one it holds itself (a Prm0, [MS-DOC] 2.9.215), made into a
// change of the usual form. A paragraph's properties and a run's are
// each given the changes that are theirs, as from the list of a run or a
// paragraph ([MS-DOC] 2.4.6.1 and 2.4.6.2).
func (r *reader) modifier(prm uint16) []byte {
	if prm&1 == 0 {
		isprm, val := prm>>1&0x7F, byte(prm>>8)
		op := prm0Sprms[isprm]
		if op == 0 || isprm == 0 && val == 0 {
			return nil // none, or one that has no effect
		}
		r.prm0 = [3]byte{byte(op), byte(op >> 8), val}
		return r.prm0[:]
	}
	if i := int(prm >> 1); i < len(r.d.prcs) {
		return r.d.prcs[i]
	}
	return nil
}

// prm0Sprms is the change a Prm0 names by its number, isprm ([MS-DOC]
// 2.9.215); zero where the number names none. Each takes an operand of
// one byte, the Prm0's val.
var prm0Sprms = [128]uint16{
	0x00: 0x2879,          // sprmCLbcCRJ
	0x04: 0x2602,          // sprmPIncLvl
	0x05: 0x2461,          // sprmPJc
	0x07: 0x2405,          // sprmPFKeep
	0x08: 0x2406,          // sprmPFKeepFollow
	0x09: 0x2407,          // sprmPFPageBreakBefore
	0x0C: sprmPIlvl,       // 0x260A
	0x0D: 0x2470,          // sprmPFMirrorIndents
	0x0E: 0x240C,          // sprmPFNoLineNumb
	0x0F: 0x2471,          // sprmPTtwo
	0x18: sprmPFInTable,   // 0x2416
	0x19: sprmPFTtp,       // 0x2417
	0x1D: 0x261B,          // sprmPPc
	0x25: 0x2423,          // sprmPWr
	0x2C: 0x242A,          // sprmPFNoAutoHyph
	0x32: 0x2430,          // sprmPFLocked
	0x33: 0x2431,          // sprmPFWidowControl
	0x35: 0x2433,          // sprmPFKinsoku
	0x36: 0x2434,          // sprmPFWordWrap
	0x37: 0x2435,          // sprmPFOverflowPunct
	0x38: 0x2436,          // sprmPFTopLinePunct
	0x39: 0x2437,          // sprmPFAutoSpaceDE
	0x3A: 0x2438,          // sprmPFAutoSpaceDN
	0x41: sprmCFRMarkDel,  // 0x0800
	0x42: sprmCFRMarkIns,  // 0x0801
	0x43: sprmCFFldVanish, // 0x0802
	0x47: sprmCFData,      // 0x0806
	0x4B: sprmCFOle2,      // 0x080A
	0x4D: 0x2A0C,          // sprmCHighlight
	0x4E: 0x0858,          // sprmCFEmboss
	0x4F: 0x2859,          // sprmCSfxText
	0x50: 0x0811,          // sprmCFWebHidden
	0x51: 0x0818,          // sprmCFSpecVanish
	0x53: 0x2A33,          // sprmCPlain
	0x55: sprmCFBold,      // 0x0835
	0x56: sprmCFItalic,    // 0x0836
	0x57: sprmCFStrike,    // 0x0837
	0x58: 0x0838,          // sprmCFOutline
	0x59: 0x0839,          // sprmCFShadow
	0x5A: 0x083A,          // sprmCFSmallCaps
	0x5B: 0x083B,          // sprmCFCaps
	0x5C: sprmCFVanish,    // 0x083C
	0x5E: sprmCKul,        // 0x2A3E
	0x62: 0x2A42,          // sprmCIco
	0x68: sprmCIss,        // 0x2A48
	0x73: sprmCFDStrike,   // 0x2A53
	0x74: 0x0854,          // sprmCFImprint
	0x75: sprmCFSpec,      // 0x0855
	0x76: sprmCFObj,       // 0x0856
	0x78: sprmPOutLvl,     // 0x2640
	0x7B: 0x2A90,          // sprmCFSdtVanish
	0x7C: 0x2A86,          // sprmCNeedFontFixup
	0x7E: 0x2443,          // sprmPFNumRMIns
}

// charProps returns the properties of a run of characters: its paragraph
// style's, then its character style's, then its own changes. Its own
// says which formatting the last two set.
func (r *reader) charProps(st *style, grpprl []byte, prm uint16) chp {
	var first *byte
	if len(grpprl) > 0 {
		first = &grpprl[0]
	}
	if st == r.lastStyle && first == r.lastGrp && len(grpprl) == r.lastLen && prm == r.lastPrm && (st != nil || first != nil) {
		return r.lastChp
	}
	var base chp
	if st != nil {
		base = st.chp
	}
	base.own = 0 // what the paragraph's style sets is not the run's own
	c := base
	c.apply(grpprl, &base)
	if c.istd != 0 {
		// A character style: what it and the styles it is based on
		// change, under the run's own changes.
		var chain [8][]byte
		n := 0
		for cs, depth := r.d.styles.get(c.istd), 0; cs != nil && cs.kind == 2 && depth < len(chain); depth++ {
			chain[n] = cs.chpx
			n++
			if cs.base == noBase {
				break
			}
			cs = r.d.styles.get(cs.base)
		}
		if n > 0 {
			c = base
			for k := n - 1; k >= 0; k-- {
				c.apply(chain[k], &base)
			}
			c.apply(grpprl, &base)
		}
	}
	if prc := r.modifier(prm); prc != nil {
		c.apply(prc, &base)
	}
	r.lastStyle, r.lastGrp, r.lastLen, r.lastPrm, r.lastChp = st, first, len(grpprl), prm, c
	return c
}

// attr sets what the text from here on is to be marked with.
func (r *reader) attr(a attrs) {
	if a == r.cur {
		return
	}
	r.closeSpan()
	r.cur = a
	if a != (attrs{}) {
		r.span, r.spanOpen = r.bt.Open(gofastcore.Span{Style: a.style, Href: a.href, Display: a.display}), true
	}
}

// flush hands the characters gathered to the builder of the block's text.
func (r *reader) flush() {
	if len(r.buf) > 0 {
		r.bt.AppendClean(r.buf)
		r.buf = r.buf[:0]
	}
}

func (r *reader) closeSpan() {
	r.flush()
	if r.spanOpen {
		r.bt.Close(r.span)
		r.spanOpen = false
	}
}

// put appends a character to the paragraph's text.
func (r *reader) put(u rune) {
	r.wrote++
	if u >= 0xD800 && u < 0xDC00 {
		r.flushHigh()
		r.high = u
		return
	}
	if u >= 0xDC00 && u < 0xE000 {
		if r.high != 0 {
			r.buf = utf8.AppendRune(r.buf, 0x10000+(r.high-0xD800)<<10+(u-0xDC00))
			r.high = 0
			return
		}
		r.buf = append(r.buf, 0xEF, 0xBF, 0xBD)
		return
	}
	r.flushHigh()
	if u == 0x2028 || u == 0x2029 {
		// The line and paragraph separators are line ends, as all the
		// go-fast libraries read them.
		r.buf = append(r.buf, '\n')
		return
	}
	if u == 0x7F {
		r.cleaned.Removed++ // a control character, which is no text
		return
	}
	if u >= 0x80 && u <= 0x9F {
		r.putC1(u)
		return
	}
	if u < 0x80 {
		r.buf = append(r.buf, byte(u))
		return
	}
	if u >= 0xFB00 && u <= 0xFB06 {
		if s := gofastcore.Ligature(u); s != "" {
			r.buf = append(r.buf, s...)
			return
		}
	}
	r.buf = utf8.AppendRune(r.buf, u)
}

// putC1 appends a code point from U+0080 to U+009F as go-fast-core's
// clean writes it, the same in every library: the windows-1252 character
// of its value (U+0085 is the ellipsis, not a line end), or U+FFFD for
// the five windows-1252 leaves undefined. It is counted, and none is
// removed.
func (r *reader) putC1(u rune) {
	var n clean.Counts
	r.buf, n = clean.AppendCounts(r.buf, []byte{0xC2, byte(u)}, clean.Verbatim)
	r.cleaned.Add(n)
}

func (r *reader) flushHigh() {
	if r.high != 0 {
		r.buf = append(r.buf, 0xEF, 0xBF, 0xBD)
		r.high = 0
	}
}

// run reads the characters from cp up to end, which are in the piece p
// and have the properties c.
func (r *reader) run(cp, end int64, p *piece, c *chp) {
	stream := r.d.txt.stream
	var a attrs
	if r.d.opts != nil && r.d.opts.Spans {
		// Only the formatting the run or its character style sets: what
		// its paragraph's style gives every run is not inline, as
		// go-fast-ooxml reads a .docx file's.
		if c.bold && c.own&fmtBold != 0 {
			a.style |= gofastcore.StyleBold
		}
		if c.italic && c.own&fmtItalic != 0 {
			a.style |= gofastcore.StyleItalic
		}
		if c.underline && c.own&fmtUnderline != 0 {
			a.style |= gofastcore.StyleUnderline
		}
		if c.strike && c.own&fmtStrike != 0 {
			a.style |= gofastcore.StyleStrike
		}
		if c.own&fmtRaised != 0 {
			if c.super {
				a.style |= gofastcore.StyleSuper
			}
			if c.sub {
				a.style |= gofastcore.StyleSub
			}
		}
	}
	if c.vanish {
		a.display = gofastcore.DisplayHidden
		if c.spec {
			// What stands at a special character of hidden text (a
			// drawn object) is hidden with it.
			r.hid = append(r.hid, [2]int64{cp, end})
		}
	}
	font := symbol.None
	if int(c.font) < len(r.d.symbols) {
		font = r.d.symbols[c.font]
	}
	if c.ins || c.del {
		r.tracked = true
	}
	// Most text is plain: one byte to a character, nothing special about
	// the run, no field's code being read.
	plain := p.narrow && !c.spec && !c.sym && !c.del && font == symbol.None && len(r.fields) == 0 && r.deep.n == 0
	if plain {
		r.attr(a)
		r.flushHigh()
		for _, b := range stream[p.fcOf(cp):p.fcOf(end)] {
			switch {
			case b >= 0x20 && b < 0x7F:
				r.buf = append(r.buf, b)
			case b >= 0x80:
				if u := narrow[b]; u > 0x9F {
					r.buf = utf8.AppendRune(r.buf, u)
				} else {
					r.putC1(u) // a byte the code page gives no character
				}
			case b == 0x7F:
				r.cleaned.Removed++
			case b == chTab:
				r.buf = append(r.buf, '\t')
			case b == chLine:
				r.buf = append(r.buf, '\n')
			case b == chNBHyphen:
				r.buf = append(r.buf, 0xE2, 0x80, 0x91) // U+2011, a hyphen that does not break
			case b == chOptional:
				r.buf = append(r.buf, 0xC2, 0xAD) // U+00AD, a soft hyphen
			}
		}
		return
	}
	for ; cp < end; cp++ {
		var u rune
		at := p.fcOf(cp)
		if p.narrow {
			u = narrow[stream[at]]
		} else {
			u = rune(le.Uint16(stream[at:]))
		}
		// The marks of a field.
		if c.spec {
			switch u {
			case chFieldBeg:
				if len(r.fields) >= maxFieldDepth || r.deep.n > 0 {
					// Nested past the bound: its result is text, its code
					// is not kept, and what it does is still counted.
					r.lost.Add(warn.CapFieldDepth, 1)
					flt, ok := r.d.fieldType(cp)
					typed := ok && fieldcode.KnownNumber(flt)
					r.countKind(r.deep.begin(!typed, typed && flt == fltIncludePicture))
					if typed {
						r.countKind(fieldcode.KindOfNumber(flt))
					}
					continue
				}
				f := field{from: cp, wrote: r.wrote}
				if flt, ok := r.d.fieldType(cp); ok && fieldcode.KnownNumber(flt) {
					f.flt, f.typed = flt, true
				}
				r.fields = append(r.fields, f)
				continue
			case chFieldSep:
				if r.deep.n > 0 {
					r.countKind(r.deep.sep())
				} else if n := len(r.fields); n > 0 && !r.fields[n-1].inResult {
					f := &r.fields[n-1]
					f.inResult = true
					f.href = hyperlink(f.code)
					f.include = f.isIncludePicture()
					if c.hasPic && !c.data && (c.ole2 || c.obj) && r.d.cfg.LinkedObject != nil {
						f.linkedObject = r.d.cfg.LinkedObject(c.pic)
					}
					// The field of an embedded object: the mark between
					// its code and its result names the object. An
					// equation is text of the paragraph, where the picture
					// of it stands.
					if c.hasPic && !c.data && (c.ole2 || c.obj) {
						f.object, f.hasObject = c.pic, true
						f.equation = r.equation(a, c.pic)
						// A Microsoft Graph chart: read in place, as a
						// slide's is, its blocks after the paragraph.
						if !f.equation && isGraph(f.code) {
							f.chart = r.chart(c.pic)
						}
					}
				}
				continue
			case chFieldEnd:
				if r.deep.n > 0 {
					r.countKind(r.deep.end())
				} else if n := len(r.fields); n > 0 {
					f := r.fields[n-1]
					r.fields = r.fields[:n-1]
					r.fieldRefers(&f)
					if r.wrote == f.wrote && f.isSymbol() && !r.inCode() {
						// A SYMBOL field with no result text: its
						// character, where the field stands.
						r.symbolField(f.code, a, c)
					}
					// A link's code is where it leads, which the text it
					// shows carries as a link: it is no note. An .docx
					// file keeps a link as an element, not as a field.
					if code := clean.TrimSpace(string(f.code)); code != "" && hyperlink(f.code) == "" {
						fc := fieldCode{code: code, from: f.from, to: cp + 1, cut: f.cut}
						if chosen, n := r.formField(&f, code, &fc); chosen != "" && r.wrote == f.wrote && !r.inCode() {
							// A drop-down form field has no result text:
							// the entry chosen is in its data, and is the
							// text the document shows where the field
							// stands.
							r.fieldText(chosen, a, c)
							r.cleaned.Add(n)
						}
						r.codes = append(r.codes, fc)
					}
				}
				continue
			}
		}
		// A field's code is not text of the paragraph.
		if r.deep.code > 0 {
			// The code of a field nested past the bound: not kept, but
			// what the field does is read from it.
			if u >= 0x20 && !c.spec && u < 0xD800 {
				var e [utf8.UTFMax]byte
				for _, b := range e[:utf8.EncodeRune(e[:], u)] {
					r.deep.add(b)
				}
			}
			continue
		}
		if n := len(r.fields); n > 0 {
			inCode := false
			href := ""
			for k := range r.fields {
				inCode = inCode || !r.fields[k].inResult
				if r.fields[k].href != "" {
					href = r.fields[k].href
				}
			}
			if inCode {
				f := &r.fields[n-1]
				for k := n - 1; k >= 0; k-- {
					if !r.fields[k].inResult {
						f = &r.fields[k]
						break
					}
				}
				if u == chPicture && c.spec && c.data && c.hasPic {
					// The data of a form field: where it is in the Data
					// stream.
					f.ffdata, f.hasFF = c.pic, true
				}
				if u >= 0x20 && !c.spec {
					f.addCode(u, &r.lost)
				}
				continue
			}
			if r.d.opts != nil && r.d.opts.Spans {
				a.href = href
			}
		}
		// A symbol (sprmCSymbol) stands at a character 0x28, which Word
		// does not always mark special (sprmCFSpec): Word itself and
		// LibreOffice read the symbol either way.
		if c.spec || u == chSymbol && c.sym {
			// A special character: a symbol stands for a character of a
			// symbol font; the others stand for what is read elsewhere (a
			// note, a picture, an object) or for nothing that is text.
			switch {
			case u == chSymbol && c.sym && c.del:
				// A symbol a tracked change removed: with the text removed.
				d := r.deletion(c)
				d.attr(a)
				if ch, ok := r.symbolRune(c.symFont, rune(c.symChar)); ok {
					d.put(ch)
					r.wrote++
				}
			case u == chSymbol && c.sym:
				r.attr(a)
				r.symbol(c.symFont, rune(c.symChar))
			case u == chPicture && r.deep.n == 0 && len(r.fields) > 0 && (r.fields[len(r.fields)-1].equation || r.fields[len(r.fields)-1].chart):
				// The picture of an equation or a chart that was read.
			case u == chPicture && c.hasPic && !c.data && len(r.pics) < 1<<12:
				r.pics = append(r.pics, inlinePic{r.objectField(), c.pic, c.vanish, r.inInclude(), r.linkHref()})
			case u == chShape && r.inInclude():
				// A shape drawn over the page whose anchor is in the
				// result of an INCLUDEPICTURE field.
				root := r.rootReader()
				if root.included == nil {
					root.included = map[int64]bool{}
				}
				if len(root.included) < maxShapes {
					root.included[cp] = true
				}
			}
			continue
		}
		if c.del {
			// Text a tracked change removed: given beside the paragraph,
			// not in it, its characters as the paragraph's are read.
			d := r.deletion(c)
			d.attr(a)
			r.wrote++
			switch {
			case u == chTab:
				d.put('\t')
			case u == chLine:
				d.put('\n')
			case u == chNBHyphen:
				d.put(0x2011)
			case u == chOptional:
				d.put(0x00AD)
			case u >= 0x20 && font != symbol.None:
				d.put(r.symbolCode(font, u))
			case u >= 0x20:
				d.put(u)
			}
			continue
		}
		r.attr(a)
		switch {
		case u >= 0x20:
			if font != symbol.None {
				r.symbolIn(font, u)
			} else {
				r.put(u)
			}
		case u == chTab:
			r.put('\t')
		case u == chLine:
			r.put('\n')
		case u == chNBHyphen:
			r.put(0x2011)
		case u == chOptional:
			r.put(0x00AD)
		}
	}
}

// maxEquations bounds the objects of a document that are looked at for
// an equation, each once: what is read of one is kept for the next place
// that shows it. A file has no more embedded objects than this that are
// found at all (warn.MaxObjects).
const maxEquations = 2 * warn.MaxObjects

// equation appends the equation of the embedded object with the given
// number, in its linear form. It reports whether the object holds an
// equation that could be read.
func (r *reader) equation(a attrs, id uint32) bool {
	if r.d.cfg.Equation == nil {
		return false
	}
	eq, seen := r.equations[id]
	if !seen && len(r.equations) >= maxEquations {
		return false // more objects than a file may have
	}
	if !seen {
		text, unmapped, ok := r.d.cfg.Equation(id)
		if ok {
			var n clean.Counts
			text, n = clean.StringCounts([]byte(text), clean.Prose)
			eq = &equation{text: text, unmapped: unmapped, cleaned: n}
		}
		if r.equations == nil {
			r.equations = map[uint32]*equation{}
		}
		r.equations[id] = eq
	}
	if eq == nil {
		return false
	}
	r.flushHigh()
	r.attr(a)
	r.buf = append(r.buf, eq.text...)
	r.eqBytes += len(eq.text)
	r.unmappedEq += eq.unmapped
	r.cleaned.Add(eq.cleaned)
	return true
}

// formField reads the data of a form field (FORMTEXT, FORMCHECKBOX,
// FORMDROPDOWN), as go-fast-ooxml reads w:ffData: the note of its code
// carries its name in field. What is typed is the field's result, and
// so is text; a drop-down list has no result text of its own, and the
// entry its data says is chosen is returned (chosen, cleaned; "" for
// none; counts is what cleaning it counted), to be written where the
// field stands if the field has no result text. A drop-down list's entries follow its code as
// a choices note, as go-fast-rtf and go-fast-odf give theirs, and a
// ticked check box as a paragraph "checked", as go-fast-odf gives a form
// control's state, each with the field's name and at the field's
// characters. The macros it runs when it is entered and left are named
// on the note of its code (AttrEntryMacro, AttrExitMacro), and the field
// is counted once as active content, a field that runs a macro. A drop-down list or a check box whose data
// cannot be read is counted.
func (r *reader) formField(f *field, code string, fc *fieldCode) (chosen string, counts clean.Counts) {
	kind := -1
	switch {
	case strings.HasPrefix(code, "FORMTEXT"):
		kind = 0
	case strings.HasPrefix(code, "FORMCHECKBOX"):
		kind = 1
	case strings.HasPrefix(code, "FORMDROPDOWN"):
		kind = 2
	default:
		return "", counts
	}
	var ff formField
	ok := false
	if f.hasFF {
		ff, ok = readFormField(r.d.dataStream(), f.ffdata)
	}
	// The names are counted with the note that gives them (after).
	prose := func(s string, n *clean.Counts) string {
		t, counts := clean.StringCounts([]byte(s), clean.Prose)
		n.Add(counts)
		return t
	}
	if ok {
		if name := prose(ff.name, &fc.named); name != "" {
			fc.name = r.lost.Name(name)
		}
		// The macros it runs: their names on the note of its code; the
		// field is one field that runs a macro, however many it names.
		runs := false
		for _, m := range [...]struct {
			from string
			to   *string
		}{{ff.entry, &fc.entry}, {ff.exit, &fc.exit}} {
			if name := prose(m.from, &fc.named); name != "" {
				*m.to = r.lost.Name(name)
				runs = true
			}
		}
		if runs {
			r.macros++
		}
	}
	loc := r.loc(fc.from, max(fc.to-fc.from, 1))
	block := func(b gofastcore.Block, n clean.Counts) {
		if fc.name != "" {
			b.Attrs[gofastcore.AttrField] = fc.name
		}
		b.Loc = loc
		fc.form = append(fc.form, formBlock{b, n})
	}
	switch {
	case ok && ff.kind == kind && kind == 2:
		var lines []string
		var n clean.Counts
		for _, e := range ff.entries {
			if e = prose(e, &n); e != "" {
				lines = append(lines, e)
			}
		}
		if len(lines) > 0 {
			block(gofastcore.Block{Kind: gofastcore.KindNote, Text: strings.Join(lines, "\n"),
				Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteChoices}}, n)
		}
		// The entry chosen, counted as the file lists them, one with no
		// text too.
		if e, has := ff.chosenEntry(); has {
			chosen = prose(e, &counts)
		}
	case ok && ff.kind == kind && kind == 1:
		if ff.checked {
			block(gofastcore.Block{Kind: gofastcore.KindParagraph, Text: "checked",
				Attrs: map[string]string{"control": "checkbox"}}, clean.Counts{})
		}
	case kind == 1 || kind == 2:
		if r.unread == nil {
			r.unread = map[string]int{}
		}
		if kind == 1 {
			r.unread[unit.UnreadCheckBoxes]++
		} else {
			r.unread[unit.UnreadDropDowns]++
		}
	}
	return chosen, counts
}

// isGraph reports whether a field's code embeds a Microsoft Graph chart
// (EMBED MSGraph.Chart.8, and the versions before it).
func isGraph(code []byte) bool {
	s := clean.TrimSpace(string(code))
	if len(s) < 5 || !strings.EqualFold(s[:5], "EMBED") {
		return false
	}
	return len(s) > 5 && strings.HasPrefix(strings.ToLower(clean.TrimSpace(s[5:])), "msgraph.chart")
}

// chart reads the Microsoft Graph chart of the object with the given
// number, keeping its blocks to follow the paragraph; it reports whether
// it read one.
func (r *reader) chart(id uint32) bool {
	if r.d.cfg.Chart == nil || len(r.charts) >= maxEquations {
		return false
	}
	blocks, cut, ok := r.d.cfg.Chart(r.ctx, id)
	if !ok {
		return false
	}
	r.charts = append(r.charts, blocks...)
	r.cut = r.cut || cut
	return true
}

// equation is an equation read from an embedded object.
type equation struct {
	text     string
	unmapped int
	cleaned  clean.Counts // what cleaning its text counted
}

// symbol appends a character of the symbol font with the given number.
func (r *reader) symbol(fontNumber uint16, code rune) {
	if ch, ok := r.symbolRune(fontNumber, code); ok {
		r.put(ch)
	}
}

// symbolRune returns the character a symbol (sprmCSymbol) stands for:
// a code of the symbol font with the given number, or of a font that is
// not one of the symbol fonts known here, whose character is as likely
// a letter of it. ok is false where it is none.
func (r *reader) symbolRune(fontNumber uint16, code rune) (rune, bool) {
	font := symbol.None
	if int(fontNumber) < len(r.d.symbols) {
		font = r.d.symbols[fontNumber]
	}
	if font == symbol.None {
		if code >= 0xF000 && code <= 0xF0FF {
			code -= 0xF000
		}
		return code, code >= 0x20
	}
	return r.symbolCode(font, code), true
}

// symbolIn appends the character a code of a symbol font stands for.
func (r *reader) symbolIn(font symbol.Font, code rune) {
	r.put(r.symbolCode(font, code))
}

// symbolCode returns the character a code of a symbol font stands for,
// U+FFFD, counted, where the font has none.
func (r *reader) symbolCode(font symbol.Font, code rune) rune {
	if code >= 0xF000 && code <= 0xF0FF {
		code -= 0xF000
	}
	if code > 0xFF {
		return code // not a code of the font: a character of its own
	}
	if ch, ok := font.Rune(byte(code)); ok {
		return ch
	}
	r.unmapped++
	return 0xFFFD
}

// prose gives s as text of the output, by go-fast-core's clean as every
// library of the series cleans prose (clean.Prose), and counts what that
// removed, read as a windows-1252 character and replaced.
func (r *reader) prose(s string) string {
	t, n := clean.StringCounts([]byte(s), clean.Prose)
	r.cleaned.Add(n)
	return t
}

// deletion returns the text removed that characters with the properties
// c are added to: the last, where the same change removed them.
func (r *reader) deletion(c *chp) *deletion {
	if n := len(r.dels); n == 0 || r.dels[n-1].by != c.delBy || r.dels[n-1].when != c.delWhen {
		r.dels = append(r.dels, deletion{by: c.delBy, when: c.delWhen})
		r.dels[len(r.dels)-1].bt.Flags = clean.Ligatures
	}
	return &r.dels[len(r.dels)-1]
}

// fieldRefers counts a field that has ended if it refers to a file
// outside the document or runs a program, as go-fast-ooxml and
// go-fast-rtf count the same fields of Word's field language
// (fieldcode): INCLUDEPICTURE, INCLUDETEXT, INCLUDE, LINK and IMPORT
// bring in a file; DDE and DDEAUTO ask a program for data; MACROBUTTON
// runs a macro when clicked; PRINT sends code to the printer; a
// HYPERLINK field whose address is
// javascript: or vbscript: runs a script when followed (where the file
// stores a type number, only if it is HYPERLINK's). A field whose result
// is an embedded object that is itself a link is counted with the
// object, not again.
func (r *reader) fieldRefers(f *field) {
	switch f.kind() {
	case fieldcode.External:
		if !f.linkedObject {
			r.external++
		}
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
	case fieldcode.Other:
		if (!f.typed || f.flt == fltHyperlink) && fieldcode.ScriptLink(f.code) {
			r.scripts++
		}
	}
}

// countKind counts a field nested past maxFieldDepth that brings in
// content from outside the document, or runs a program, a macro or code
// on the printer. Its code is not kept (limit.exceeded says so), so a
// HYPERLINK field's address is not read.
func (r *reader) countKind(k fieldcode.Kind) {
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

// kind is what the field does: by the type number the file stores for
// it where there is one, which does not depend on the language of the
// instruction (Word in French writes INCLUREIMAGE), else by the first
// word of its instruction.
func (f *field) kind() fieldcode.Kind {
	if f.typed {
		return fieldcode.KindOfNumber(f.flt)
	}
	return fieldcode.KindOf(fieldcode.Type(f.code))
}

// isIncludePicture reports whether the field is an INCLUDEPICTURE field,
// by its type number or else its first word.
func (f *field) isIncludePicture() bool {
	if f.typed {
		return f.flt == fltIncludePicture
	}
	return fieldcode.Type(f.code) == "INCLUDEPICTURE"
}

// fltIncludePicture is the type number of INCLUDEPICTURE ([MS-DOC] 2.9.90).
const fltIncludePicture = 0x43

// fltHyperlink is the type number of HYPERLINK ([MS-DOC] 2.9.90).
const fltHyperlink = 0x58

// fieldActive gives the active content a part's fields hold, besides the
// DDE fields (which Summary says): the fields that run a macro (form
// fields with an entry or exit macro, and MACROBUTTON fields), as
// go-fast-odf counts a text:execute-macro field; HYPERLINK fields whose
// address runs a script; fields that send code to the printer.
func fieldActive(macros, buttons, scripts, prints int) []gofastcore.Active {
	var active []gofastcore.Active
	if n := macros + buttons; n > 0 {
		active = append(active, unit.Count(unit.ActiveMacroField, n))
	}
	if scripts > 0 {
		active = append(active, unit.Count(unit.ActiveScriptLink, scripts))
	}
	if prints > 0 {
		active = append(active, unit.Count(unit.ActivePrintField, prints))
	}
	return active
}

// inCode reports whether the code of a field is being read.
func (r *reader) inCode() bool {
	if r.deep.code > 0 {
		return true
	}
	for k := range r.fields {
		if !r.fields[k].inResult {
			return true
		}
	}
	return false
}

// inInclude reports whether the character being read is in the result
// of an INCLUDEPICTURE field.
func (r *reader) inInclude() bool {
	if r.deep.inIncl > 0 {
		return true
	}
	for k := range r.fields {
		if r.fields[k].include && r.fields[k].inResult {
			return true
		}
	}
	return false
}

// objectField returns the number of the embedded object whose field's
// result the character being read stands in (the innermost), or "". In the
// AutoText of a template it is "": the objects have their numbers among the
// children once the body is read.
func (r *reader) objectField() string {
	if r.d.store != "" {
		return ""
	}
	for k := len(r.fields) - 1; k >= 0; k-- {
		if f := &r.fields[k]; f.inResult && f.hasObject {
			return strconv.FormatUint(uint64(f.object), 10)
		}
	}
	return ""
}

// objectAttr is the key, never written out, by which the picture of an
// embedded object waits for the number of the object's document.
const objectAttr = "\x00object"

// linkHref returns where the link the character being read stands in
// leads: the result of the innermost HYPERLINK field it is in, or "".
func (r *reader) linkHref() string {
	for k := len(r.fields) - 1; k >= 0; k-- {
		if r.fields[k].href != "" {
			return r.fields[k].href
		}
	}
	return ""
}

// inBody reports whether the reader reads the body itself: not a header
// or footer, a note, a comment, a text box or a table cell, where a
// thematic break is no break between topics (as go-fast-ooxml and
// go-fast-rtf give one only in the body).
func (r *reader) inBody() bool { return r.root == nil && !r.hdr && !r.inCell }

// noteNumber gives the number of the next note of a kind (0 footnotes, 1
// endnotes) the program numbers, whose reference is at cp in the main
// text. The count runs through the document in the order the notes are
// referred to, from the first section's first number, and begins again
// at a section that restarts it or names a first number of its own, as
// go-fast-ooxml counts notes; a restart on each page goes on (there are
// no pages here).
func (r *reader) noteNumber(kind int, cp int64) (number, format string) {
	d := r.d
	if !r.noteInit[kind] {
		r.noteInit[kind] = true
		r.noteValue[kind] = d.effectiveNotes(kind, 0).start - 1
	}
	section := d.sectionOf(cp)
	for r.noteSect[kind] < section {
		r.noteSect[kind]++
		next := r.noteSect[kind]
		if next < len(d.sectNotes) {
			if pr := d.effectiveNotes(kind, next); d.sectNotes[next][kind].start != 0 || pr.restart == rncRstSect {
				r.noteValue[kind] = pr.start - 1
			}
		}
	}
	r.noteValue[kind]++
	format = d.effectiveNotes(kind, section).format
	return numbering.FormatNumber(r.noteValue[kind], format), format
}

// rootReader returns the reader of the body.
func (r *reader) rootReader() *reader {
	if r.root != nil {
		return r.root
	}
	return r
}

// hyperlink returns where a field leads if its code is that of a link:
// HYPERLINK "address" \l "place".
func hyperlink(code []byte) string {
	s := clean.TrimSpace(string(code))
	if len(s) < 9 || !strings.EqualFold(s[:9], "HYPERLINK") {
		return ""
	}
	s = s[9:]
	// The arguments: quoted strings, and switches that begin with a
	// backslash; the switch \l is followed by a place in the target.
	var target, place string
	for len(s) > 0 {
		s = strings.TrimLeft(s, " \t")
		if s == "" {
			break
		}
		var word string
		if s[0] == '"' {
			end := strings.IndexByte(s[1:], '"')
			if end < 0 {
				word, s = s[1:], ""
			} else {
				word, s = s[1:1+end], s[2+end:]
			}
		} else {
			end := strings.IndexAny(s, " \t")
			if end < 0 {
				word, s = s, ""
			} else {
				word, s = s[:end], s[end:]
			}
			if strings.HasPrefix(word, `\`) {
				if strings.EqualFold(word, `\l`) {
					s = strings.TrimLeft(s, " \t")
					if strings.HasPrefix(s, `"`) {
						if end := strings.IndexByte(s[1:], '"'); end >= 0 {
							place, s = s[1:1+end], s[2+end:]
						} else {
							place, s = s[1:], ""
						}
					} else if end := strings.IndexAny(s, " \t"); end >= 0 {
						place, s = s[:end], s[end:]
					} else {
						place, s = s, ""
					}
				}
				continue
			}
		}
		if target == "" {
			target = strings.ReplaceAll(word, `\\`, `\`)
		}
	}
	if place != "" {
		target += "#" + place
	}
	return clean.Address(target)
}

// dttm reads a date and time as Word packs it into 32 bits ([MS-DOC]
// 2.9.52): minutes, hours, the day of the month, the month, the years
// since 1900, the day of the week. It is local time with no zone; it is
// given as written, in ISO 8601 with no zone, as go-fast-rtf reads
// RTF's. Zero is no date: "" and ok. A value that is not a date (a month
// 0 or 13, a day its month does not have, an hour past 23) gives "" and
// not ok: it is not made into another date.
func dttm(v uint32) (iso string, ok bool) {
	if v == 0 {
		return "", true
	}
	minute, hour, day := int(v&0x3F), int(v>>6&0x1F), int(v>>11&0x1F)
	month, year := int(v>>16&0xF), 1900+int(v>>20&0x1FF)
	if !unit.ValidDate(year, month, day) || hour > 23 || minute > 59 {
		return "", false
	}
	return fmt.Sprintf("%04d-%02d-%02dT%02d:%02d:00", year, month, day, hour, minute), true
}

// noteDate reads the packed date of a comment (the DTTM of its
// ATRDPost10) or of a tracked deletion (sprmCDttmRMarkDel) for its
// note's Attrs["date"]. One that is not a date is kept as written, the
// number in decimal, and kept says so: it is counted where the note is
// given (reader.keptDates).
func noteDate(v uint32) (date string, kept bool) {
	iso, ok := dttm(v)
	if !ok {
		return strconv.FormatUint(uint64(v), 10), true
	}
	return iso, false
}

// keptDatesMessage says that the dates of n notes are kept as written,
// in the words a date of the properties is said in (metadata), and
// word for word as go-fast-rtf says it.
func keptDatesMessage(n int) string {
	if n == 1 {
		return `1 date of a comment or of a tracked deletion is not a date that can be read; it is kept as written in the note's Attrs["date"]`
	}
	return strconv.Itoa(n) + ` dates of comments or of tracked deletions are not dates that can be read; they are kept as written in the notes' Attrs["date"]`
}

// after returns the blocks that follow the paragraph just read, whose
// characters were cp0 up to end: the text its tracked changes removed,
// the codes of its fields, and the notes it refers to. What cleaning
// counted in each is counted where the block is given.
func (r *reader) after(cp0, end int64) []gofastcore.Block {
	before := r.cleaned
	defer func() { r.beside.Add(warn.Less(r.cleaned, before)) }()
	var out []gofastcore.Block
	add := func(b gofastcore.Block) bool {
		if b.Text == "" {
			return false
		}
		if !r.room.Take(gofastcore.BlockCost + len(b.Text) + unit.HrefBytes(b.Spans)) {
			r.cut = true
			return false
		}
		out = append(out, b)
		return true
	}
	// dated gives the note b of a comment or of a tracked deletion its
	// date and its author, and counts what cleaning the author's name
	// did, and a date kept as written, where the note is given.
	dated := func(b gofastcore.Block, when uint32, author string) bool {
		date, kept := noteDate(when)
		if date != "" {
			b.Attrs[gofastcore.AttrDate] = date
		}
		who, n := clean.StringCounts([]byte(author), clean.Prose)
		if who = clean.Label(who); who != "" {
			b.Attrs[gofastcore.AttrAuthor] = who
		}
		if !add(b) {
			return false
		}
		r.cleaned.Add(n)
		if kept {
			r.keptDates++
		}
		return true
	}
	for i := range r.dels {
		d := &r.dels[i]
		d.close()
		text, spans, display := d.bt.Finish()
		b := gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Spans: spans, Display: display, Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteDeletion}}
		who := ""
		if int(d.by) < len(r.d.revisers) {
			who = r.d.revisers[d.by]
		}
		if dated(b, d.when, who) || text == "" {
			r.cleaned.Add(warn.Built(&d.bt))
		}
	}
	r.dels = r.dels[:0]
	for _, fc := range r.codes {
		// The bound is on the code as it is given: a code point from
		// U+0080 to U+009F is two bytes read and three written.
		code, n, over := warn.CleanBounded([]byte(fc.code), clean.Prose, maxFieldCode)
		if over > 0 && !fc.cut {
			r.lost.Add(warn.CapFieldCode, 1)
		}
		// Its place: the field, from its begin mark to its end mark, in
		// however many paragraphs. A form field's carries its name, and
		// what its data gives follows it (formField).
		b := gofastcore.Block{Kind: gofastcore.KindNote, Text: code,
			Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteField, gofastcore.AttrStored: gofastcore.StoredFieldCode},
			Loc:   r.loc(fc.from, max(fc.to-fc.from, 1))}
		if fc.name != "" {
			b.Attrs[gofastcore.AttrField] = fc.name
		}
		if fc.entry != "" {
			b.Attrs[AttrEntryMacro] = fc.entry
		}
		if fc.exit != "" {
			b.Attrs[AttrExitMacro] = fc.exit
		}
		if add(b) || code == "" {
			r.cleaned.Add(n)
			r.cleaned.Add(fc.named)
		}
		for _, f := range fc.form {
			if add(f.Block) {
				r.cleaned.Add(f.cleaned)
			}
		}
	}
	r.codes = r.codes[:0]
	// Pictures in the line of the text.
	for _, pic := range r.pics {
		n := len(out)
		out = r.inline(out, pic.at, pic.include, pic.href, pic.object)
		for k := n; k < len(out); k++ {
			b := &out[k]
			if pic.hidden {
				b.SetDisplayWhole(gofastcore.DisplayHidden)
			}
			// The note that stands for a picture left out (ImagesNone)
			// carries nothing of the picture but its place and what is
			// declared of it: it does not name the object's document.
			if pic.object != "" && b.Image != nil {
				if b.Attrs == nil {
					b.Attrs = map[string]string{}
				}
				b.Attrs[objectAttr] = pic.object
			}
		}
	}
	r.pics = r.pics[:0]
	// The charts read in the paragraph, after its pictures, as a slide
	// gives a chart where its picture stands.
	out = append(out, r.charts...)
	r.charts = r.charts[:0]
	if r.hdr {
		// What is anchored in a header: its pictures and text boxes.
		return append(out, r.anchored(cp0, end)...)
	}
	if r.root != nil {
		return out // notes are referred to from the main text only
	}
	out = append(out, r.anchored(cp0, end)...)
	d := r.d
	// Footnotes and endnotes: numbered in the order they are referred to,
	// those the program numbers.
	note := func(of *notes, base, length int64, kind int) {
		from, to := of.between(cp0, end+1)
		for i := from; i < to && i+1 < len(of.text); i++ {
			lo, hi := base+of.text[i], base+of.text[i+1]
			if hi > base+length || hi <= lo {
				continue
			}
			// A note the program numbers has its number, counted as the
			// document and its sections say (format, first number,
			// restart), as go-fast-ooxml counts them; one with a mark of
			// its author's begins with that mark, in its own text.
			marker, format := "", ""
			if of.auto[i] {
				marker, format = r.rootReader().noteNumber(kind, of.refs[i])
			}
			text, spans, display, beside, n := r.lines(lo, hi)
			switch {
			case add(gofastcore.Block{Kind: gofastcore.KindFootnote, Text: text, Spans: spans, Display: display, Marker: marker,
				Loc: r.loc(lo, hi-lo)}):
				if marker != "" && !numbering.Known(format) && r.num.Unknown != nil {
					// A number written in decimal because its format is
					// not known is counted where it is given, as a
					// list's is.
					r.num.Unknown.Add(format, 1)
				}
			case text != "":
				r.cleaned = warn.Less(r.cleaned, n)
			}
			out = append(out, beside...)
		}
	}
	note(&d.ftn, d.ftnAt, d.f.ccpFtn, 0)
	note(&d.edn, d.ednAt, d.f.ccpEdn, 1)
	from, to := d.atn.between(cp0, end+1)
	for i := from; i < to && i+1 < len(d.atn.text); i++ {
		lo, hi := d.atnAt+d.atn.text[i], d.atnAt+d.atn.text[i+1]
		if hi > d.atnAt+d.f.ccpAtn || hi <= lo {
			continue
		}
		text, spans, display, beside, n := r.lines(lo, hi)
		b := gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Spans: spans, Display: display, Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteComment},
			Loc: r.loc(lo, hi-lo)}
		author := ""
		if who := int(d.atnAuthor[i]); who < len(d.authors) {
			author = d.authors[who]
		}
		var when uint32
		if i < len(d.atnDate) {
			when = d.atnDate[i]
		}
		if !dated(b, when, author) && text != "" { // the date as go-fast-ooxml gives w:date
			r.cleaned = warn.Less(r.cleaned, n)
		}
		out = append(out, beside...)
	}
	return out
}

// story reads the characters from cp up to limit into blocks.
func (r *reader) story(cp, limit int64) []gofastcore.Block {
	var out []gofastcore.Block
	var tbl *tableBuilder
	var pending []gofastcore.Block // what follows paragraphs of a table, given after it
	// The flags of the cells of the table row being read and of the row
	// before, read from the row's definition, which is on the mark that
	// ends it, where a list item in a cell needs them.
	var rowFlags, aboveFlags []uint16
	rowKnown := false
	t := &r.d.txt
	flush := func() {
		rowFlags, aboveFlags, rowKnown = nil, nil, false
		if tbl != nil {
			if b, ok := tbl.block(r); ok {
				out = append(out, b)
			}
			tbl = nil
		}
		out = append(out, pending...)
		pending = nil
	}
	for n := 0; cp < limit && !r.cut; n++ {
		if n&255 == 255 && r.ctx.Err() != nil {
			break
		}
		if t.find(cp) < 0 {
			// Past the pieces, or in a gap between two: the next piece.
			next := limit
			for i := range t.pieces {
				if t.pieces[i].cp > cp {
					next = t.pieces[i].cp
					break
				}
			}
			if next >= limit {
				break
			}
			cp = next
			continue
		}
		end, mark := r.paraEnd(cp, limit)
		p, st := r.paraProps(min(end, limit-1))
		inTable := p.inTable || p.itap > 0
		r.inCell = inTable
		r.merged = false
		if inTable && p.itap <= 1 && !p.ttp && p.ilfo > 0 && p.ilfo != 0x07FF {
			if !rowKnown {
				rowFlags, rowKnown = r.rowFlags(cp, limit), true
			}
			at := 0
			if tbl != nil {
				at = len(tbl.cur)
			}
			r.merged = at < len(rowFlags) && rowFlags[at]&(tcVertMerge|tcVertRestart) == tcVertMerge &&
				at < len(aboveFlags) && aboveFlags[at]&tcVertMerge != 0
		}
		r.chars(cp, end, st)
		b, ok := r.finish(&p, st, cp, min(end, limit-1))
		if r.keepCounts && !inTable && b.Marker != "" {
			r.labelNotGiven() // a header's text is given without its labels
		}
		counts := warn.Less(r.cleaned, r.mark)
		if r.keepCounts && ok && !inTable && counts != (clean.Counts{}) {
			r.textCounts = append(r.textCounts, textCount{text: b.Text, n: counts})
		}
		// Its characters, the mark that ends it included: what a
		// citation of a .doc points at (Location.Chars).
		at, atCut := charsLoc(cp, end+1-cp)
		r.charsCut = r.charsCut || atCut
		if ok {
			b.Loc.Chars, b.Loc.CharsLength = at.Chars, at.CharsLength
		}
		notes := r.after(cp, end)
		for i := range notes {
			// What the paragraph holds (a field's code, text removed, a
			// picture) is placed at its characters, where it has none of
			// its own (a footnote has its story's).
			if l := &notes[i].Loc; l.CharsLength == 0 && l.Chars == 0 {
				l.Chars, l.CharsLength = at.Chars, at.CharsLength
			}
		}
		switch {
		case inTable:
			if tbl == nil {
				tbl = &tableBuilder{}
			}
			tbl.place(cp, end+1)
			var unknown []string
			if b.Marker != "" {
				unknown = r.num.LastUnknown()
			}
			tbl.count(counts, unknown)
			switch {
			case p.itap > 1:
				// A table inside a cell: its text is the cell's, its cells
				// parted by tabs and its rows by line breaks.
				if !p.innerTtp {
					tbl.text(cellText(&b), ok, b.Display)
					if p.innerCell {
						tbl.join = "\t"
					}
				} else if r.markHidden(end, st) {
					// The mark that ends a row of the inner table is
					// hidden: that row is. Its text is text of the outer
					// cell, which is text without parts, so the cell is
					// declared hidden as a whole, as for any hidden text
					// in it.
					tbl.cellD |= gofastcore.DisplayHidden
				}
			case p.ttp:
				// The mark that ends the row has properties as any
				// character has: hidden, it hides the row.
				tbl.row(r.room, r.cut, p.table, p.header, r.markHidden(end, st))
				r.cut = r.cut || tbl.cut
				aboveFlags, rowFlags, rowKnown = cellFlags(p.table), nil, false
			default:
				tbl.text(cellText(&b), ok, b.Display)
				if mark == chCell {
					tbl.cell()
				}
			}
			pending = append(pending, notes...)
		default:
			flush()
			if ok {
				out = append(out, b)
			}
			out = append(out, notes...)
		}
		cp = end + 1
	}
	flush()
	return r.joinCode(out)
}

// joinCode makes consecutive paragraphs of code one block, their lines
// joined by blocktext.Lines. Paragraphs with something declared of them
// stay blocks of their own. The mark of a picture left out (ImagesNone,
// altNote) parts paragraphs as the picture's block does, and is dropped
// here: every block of a story passes through here once.
func (r *reader) joinCode(out []gofastcore.Block) []gofastcore.Block {
	code := func(b *gofastcore.Block) bool { return b.Kind == gofastcore.KindCode && b.Display == 0 }
	w := 0
	for i := 0; i < len(out); {
		if leftOut(&out[i]) {
			i++
			continue
		}
		j := i + 1
		if code(&out[i]) {
			for j < len(out) && code(&out[j]) {
				j++
			}
		}
		b := out[i]
		if j-i > 1 {
			for k := i; k < j; k++ {
				r.joined.Add("", out[k].Text, out[k].Spans, 0)
			}
			b.Text, b.Spans, _ = r.joined.Finish()
			// Its characters: from its first paragraph's to its last's
			// (charsLoc keeps the end of each at 2^32-1 or before, and
			// the paragraphs are in order).
			if last := out[j-1].Loc; b.Loc.CharsLength > 0 && last.CharsLength > 0 && last.Chars >= b.Loc.Chars {
				b.Loc.CharsLength = last.Chars + last.CharsLength - b.Loc.Chars
			}
		}
		out[w] = b
		w++
		i = j
	}
	clear(out[w:])
	return out[:w]
}

// chars reads the characters of a paragraph, from cp up to end, into the
// paragraph's text.
func (r *reader) chars(cp, end int64, st *style) {
	t := &r.d.txt
	r.buf = r.buf[:0]
	r.bt.Reset()
	r.bt.Flags = clean.Ligatures
	r.spanOpen = false
	r.eqBytes = 0
	r.mark = r.cleaned
	r.hid = r.hid[:0]
	r.cur, r.high = attrs{}, 0
	for cp < end {
		i := t.find(cp)
		if i < 0 {
			break
		}
		p := &t.pieces[i]
		fc := p.fcOf(cp)
		grpprl, endFC := r.chpx.chpx(t.stream, fc)
		runEnd := min(p.cp+(endFC-p.fc)/p.width(), p.end(), end)
		if runEnd <= cp {
			runEnd = cp + 1
		}
		c := r.charProps(st, grpprl, p.prm)
		r.run(cp, runEnd, p, &c)
		cp = runEnd
	}
	r.flushHigh()
	r.closeSpan()
}

// markHidden reports whether the mark that ends a paragraph, the
// character at cp, is hidden text.
func (r *reader) markHidden(cp int64, st *style) bool {
	c, _ := r.markProps(cp, st)
	return c.vanish
}

// markProps returns the character properties of the mark that ends a
// paragraph, the character at cp; ok is false where there is no
// character there.
func (r *reader) markProps(cp int64, st *style) (c chp, ok bool) {
	t := &r.d.txt
	i := t.find(cp)
	if i < 0 {
		return c, false
	}
	p := &t.pieces[i]
	grpprl, _ := r.chpx.chpx(t.stream, p.fcOf(cp))
	return r.charProps(st, grpprl, p.prm), true
}

// rowFlags returns the flags of the cells of the table row that has
// the paragraph at cp, from the definition on the mark that ends the
// row, or nil where the row has none before limit.
func (r *reader) rowFlags(cp, limit int64) []uint16 {
	for cp < limit {
		end, _ := r.paraEnd(cp, limit)
		q, _ := r.paraProps(min(end, limit-1))
		if !q.inTable && q.itap == 0 {
			return nil
		}
		if q.ttp && q.itap <= 1 {
			return cellFlags(q.table)
		}
		if end < cp {
			return nil
		}
		cp = end + 1
	}
	return nil
}

// finish makes the block of the paragraph just read, which begins at
// cp0 and whose mark, or last character where its story ends without
// one, is at end. ok is false for a paragraph with no text, which is
// spacing.
func (r *reader) finish(p *pap, st *style, cp0, end int64) (gofastcore.Block, bool) {
	// Space at the ends is not text of the paragraph.
	before := warn.Built(&r.bt)
	text, spans, display := r.bt.Finish()
	r.cleaned.Add(warn.Since(&r.bt, before))
	// A list item in a cell merged into the one above it is neither
	// counted nor labelled, as Word shows it.
	listed := p.ilfo > 0 && p.ilfo != 0x07FF && !r.merged
	if text == "" {
		// An empty paragraph is spacing. A numbered one still counts in
		// its list, as it does in Word; in a table cell its label is
		// text of the cell, as Word shows it (a column of numbers), and
		// is given as a list item with no text, which only a cell uses.
		// One of the Horizontal Line style in the body is a thematic
		// break, as go-fast-core reads that style.
		if listed {
			marker, ordered, ok := r.label(p, st, end)
			given := ok && marker != "" && r.inCell && r.room.Take(len(marker))
			if !given {
				r.labelNotGiven()
			}
			if given {
				return gofastcore.Block{Kind: gofastcore.KindListItem, Ordered: ordered, Marker: marker, Display: display}, true
			}
			if ok && marker != "" && r.inCell {
				r.cut = true
				r.cleaned = r.mark
				return gofastcore.Block{}, false
			}
		}
		if st != nil && st.role == roleBreak && r.inBody() && r.room.Take(gofastcore.BlockCost) {
			return gofastcore.Block{Kind: gofastcore.KindThematicBreak, Origin: gofastcore.OriginNative, Display: display}, true
		}
		return gofastcore.Block{}, false
	}
	// Every paragraph is counted, wherever it stands. A paragraph the
	// document has no room for ends the reading; what was read is kept.
	cost := len(text) + unit.HrefBytes(spans) // link targets too, each time written
	if !r.inCell {
		cost += gofastcore.BlockCost // a cell's paragraphs are charged with its table
	}
	if !r.room.Take(cost) {
		r.cut = true
		r.cleaned = r.mark // the paragraph is not given
		return gofastcore.Block{}, false
	}
	b := gofastcore.Block{Kind: gofastcore.KindParagraph, Text: text, Spans: spans, Display: display}
	// A paragraph that is an equation and nothing else.
	formula := r.eqBytes > 0 && r.eqBytes == len(text)
	// The bookmark that starts the paragraph is its anchor (a table's
	// cell has none).
	if mark, ok := r.d.bookmarks[cp0]; ok && r.root == nil && !r.inCell {
		b.Loc.Anchor = r.lost.Label(r.name(mark))
	}
	var marker string
	var ordered, numbered bool
	if listed {
		marker, ordered, numbered = r.label(p, st, end)
	}
	kind, outline, nested := roleNone, int8(-1), uint8(0)
	if st != nil {
		kind, outline, nested = st.role, st.outline, st.nested
	}
	if p.outline < 9 {
		outline = int8(p.outline)
	}
	switch {
	case kind == roleTitle:
		b.Kind, b.Level = gofastcore.KindHeading, 1
		b.Attrs = map[string]string{gofastcore.AttrStyle: gofastcore.StyleTitle}
	case kind == roleSubtitle:
		b.Kind, b.Level = gofastcore.KindHeading, 2
		b.Attrs = map[string]string{gofastcore.AttrStyle: gofastcore.StyleSubtitle}
	case outline >= 0 && outline < 10:
		b.Kind, b.Level = gofastcore.KindHeading, uint8(outline)+1
		if b.Level > 6 {
			// The model has six heading levels; Word has nine.
			b.Attrs = map[string]string{gofastcore.AttrLevel: strconv.Itoa(int(b.Level))}
			r.clamped++
			b.Level = 6
		}
		b.Marker = marker // a numbered heading keeps its number
	case numbered:
		b.Kind, b.Ordered, b.Marker = gofastcore.KindListItem, ordered, marker
		b.Level = 1
		switch {
		case p.ilvl > 0:
			b.Level = p.ilvl + 1
		case nested > 0:
			b.Level = nested
		}
	case kind == roleQuote:
		b.Kind, b.Level = gofastcore.KindQuote, 1
	case kind == roleCode:
		b.Kind = gofastcore.KindCode
	case formula:
		b.Kind = gofastcore.KindFormula
		b.Attrs = map[string]string{gofastcore.AttrNotation: gofastcore.NotationUnicodeMath}
	}
	if listed && b.Marker == "" {
		r.labelNotGiven()
	}
	return b, true
}

// label advances the paragraph's list and returns its label; mark is
// where the mark that ends the paragraph is. Where a level of the
// document's lists numbers in a language's words, the label is written
// in the language the file states for it (labelLanguage).
func (r *reader) label(p *pap, st *style, mark int64) (marker string, ordered, ok bool) {
	level := int(p.ilvl)
	if level >= numbering.MaxLevels {
		level = numbering.MaxLevels - 1
	}
	// What cleaning did to the label's text, where its level was read,
	// is counted for this label; labelNotGiven takes it back.
	r.labelCleaned = r.d.levelCleaned[r.d.lists.Level(int(p.ilfo), level)]
	r.cleaned.Add(r.labelCleaned)
	if !r.d.listWords {
		return r.num.Next(r.d.lists, int(p.ilfo), level)
	}
	// The lists are the document's, which several readers may read at
	// once: the language is set on a copy.
	lists := *r.d.lists
	lists.Language = r.labelLanguage(p, st, level, mark)
	return r.num.Next(&lists, int(p.ilfo), level)
}

// labelNotGiven takes back, from the numbers written in decimal for a
// format not known, those of the label that label returned last: the
// label is not given (a paragraph with no text outside a table, a title,
// a quotation), and only the numbers of labels given are counted
// (text.numbering_format_unknown).
func (r *reader) labelNotGiven() {
	r.cleaned = warn.Less(r.cleaned, r.labelCleaned)
	r.labelCleaned = clean.Counts{}
	r.unknownNotGiven(r.num.LastUnknown())
}

// unknownNotGiven takes back label numbers written in decimal for the
// formats not known, of labels that are not given.
func (r *reader) unknownNotGiven(formats []string) {
	if r.num.Unknown == nil {
		return
	}
	for _, format := range formats {
		r.num.Unknown.Add(format, -1)
	}
}

// fieldCode is the code of a field that ended, and the characters the
// field covers: from its begin mark up to its end mark's end.
type fieldCode struct {
	code     string
	from, to int64
	// name is a form field's name, and form the blocks its data gives
	// after its code: a drop-down list's entries, a ticked check box.
	// entry and exit are the macros it runs when it is entered and left.
	// named is what cleaning counted in the three names.
	name        string
	form        []formBlock
	entry, exit string
	named       clean.Counts
	// cut says the code was cut at maxFieldCode as it was read, and
	// counted so.
	cut bool
}

// formBlock is a block a form field's data gives, with what cleaning its
// text counted.
type formBlock struct {
	gofastcore.Block
	cleaned clean.Counts
}
