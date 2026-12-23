package ppt

import (
	"bytes"
	"cmp"
	"context"
	"github.com/go-fast-docs/go-fast-core/order"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/blocktext"
	"github.com/go-fast-docs/go-fast-core/cfb"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/label"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// The kinds of text a text header names ([MS-PPT] 2.13.33).
const (
	textTitle       = 0
	textBody        = 1
	textNotes       = 2
	textOther       = 4
	textCenterBody  = 5
	textCenterTitle = 6
	textHalfBody    = 7
	textQuarterBody = 8
)

// The kinds of placeholder ([MS-PPT] 2.13.20).
const (
	phMasterDate   = 7
	phMasterNumber = 8
	phMasterFooter = 9
	phMasterHeader = 10
	// The picture of the slide on the notes master and on a notes page.
	phMasterNotesSlideImage = 5
	phNotesSlideImage       = 11
	phNotesBody             = 12
	phTitle                 = 13
	phBody                  = 14
	phCenterTitle           = 15
	phSubTitle              = 16
	phVertTitle             = 17
	phVertBody              = 18
)

// rect is a rectangle on a slide, in points.
type rect struct{ x0, y0, x1, y1 float64 }

// para is one paragraph of a shape's text.
type para struct {
	text   string
	level  int
	bullet int8   // 1 the paragraph has a bullet, -1 it has none, 0 it does not say
	mark   string // the bullet's character, if the paragraph says
	font   int    // the bullet's font, by number; -1 where it does not say
	spans  []gofastcore.Span
	ext    int // which of the shape's automatic numberings is its
}

// item is what a shape puts on a slide.
type item struct {
	at          rect
	placeholder int // the kind of placeholder, or -1
	textKind    int // the kind of its text, or -1
	paras       []para
	blip        uint32 // the picture it shows, from 1; 0 for none
	object      uint32 // the storage of the embedded object it shows, or 0
	// The small ones stand together: a slide can have millions of items,
	// and each eight bytes of one count.
	shown  officeart.Shown // how it shows the picture
	placed bool            // at is set
	media  bool            // it plays a sound or a video
	hidden bool
	fields bool // its text has fields, which each slide fills in
	alt    string
	href   string                    // where the shape leads when clicked, if it is a link and not active content
	rows   [][]string                // of a table
	name   string                    // of a table: the name the file gives its group (wzName), as it is
	cells  []gofastcore.DisplayCells // of a table: the cells that hold the text of a hidden shape
	raw    []byte                    // the records of its text
	autos  []auto                    // the automatic numbers of its paragraphs, by the run that names them
	// unit is the top-level shape or group of the drawing it is, or is
	// in, from 1: what is read as one thing in the order of reading.
	unit int
	// lines counts the paragraphs of its text that have characters or a
	// field, though the field be empty: of a text with fields, what a
	// page that fills them in can give at most (Deck.blocks).
	lines int
	// rec is, for a shape of a master, the notes master or the handout
	// master (slideReader.inMaster), the place of its record (the
	// group's, for a table) in the stream, which every block it gives on
	// a slide records with its box (slideReader.record). A shape of a
	// notes page (slideReader.onNotes) has it too: its blocks have no
	// box, and the record is where they are.
	rec recPlace
	// counts is what cleaning counted in its text and its alternative
	// text, for the few that have any: counted where a block gives them
	// (slideReader.count), on each slide for a master's.
	counts []readCount
}

// readCount is what cleaning counted in a paragraph of an item (at, its
// place in paras), in a row of a table (its place in rows), or in the
// alternative text (inAlt).
type readCount struct {
	at int
	n  clean.Counts
}

// inAlt stands for the alternative text in readCount.
const inAlt = -1

// counted keeps what cleaning counted in the text of the item at at.
func (it *item) counted(at int, n clean.Counts) {
	if n != (clean.Counts{}) {
		it.counts = append(it.counts, readCount{at, n})
	}
}

// ofAlt returns the counts of the item's alternative text alone, for a
// copy of it whose text is read again.
func (it *item) ofAlt() (out []readCount) {
	for _, c := range it.counts {
		if c.at == inAlt {
			out = append(out, c)
		}
	}
	return out
}

// count counts what cleaning counted in the text of the item at at,
// which a block now gives.
func (s *slideReader) count(it *item, at int) {
	for i := range it.counts {
		if it.counts[i].at == at {
			s.cleaned.Add(it.counts[i].n)
		}
	}
}

// slideReader reads one slide.
type slideReader struct {
	d    *Deck
	ctx  context.Context
	room *gofastcore.TextBudget
	ref  *slideRef
	lost warn.Lost
	cut  bool
	// tableCuts is the tables of the slide the text ran out in.
	tableCuts warn.TableCuts
	cleaned   clean.Counts      // what cleaning counted in the text given (go-fast-core's clean and blocktext)
	bt        blocktext.Builder // the text of the paragraph being read
	joined    blocktext.Lines   // the paragraphs of a title being joined
	unmapped  int               // characters of equations that Unicode has nothing for
	sawImage  bool
	budget    bool
	drawn     *metafile.Remarks // what there is to say of the drawings of Windows shown
	programs  int               // actions that start a program, open a file or run a macro
	// targets counts those of them whose target (the macro's name, the
	// program, the file) is not text: unread content.
	targets int
	// actions are the code blocks of what those actions would run, read
	// as text (action), one for each record of an action, each record
	// once (given, by where it is in the stream); again says the text
	// being read is a master's read again for the slide, whose actions
	// were given with the master.
	actions []actionBlock
	given   map[int64]bool
	again   bool
	unread  map[string]int // content of kinds that are not read, by kind
	linked  int            // pictures linked to files outside the presentation
	onNotes bool           // the shapes being read are a notes page's
	onPaper bool           // the shapes being read are the notes master's
	// asWritten says the fields of the text being read keep the
	// characters the file writes for them: no slide puts a number, a
	// date or a footer in them (storedMasters).
	asWritten bool
	// inMaster says the shapes being read are a master's, the notes
	// master's or the handout master's: each item records where its
	// record is (item.loc).
	inMaster bool
	// The working space of arrange, kept from one call to the next.
	units, members []order.Item
	order          []int
	meta           []fieldAt       // the working space of text
	props          officeart.Props // the properties of the shape being read
	damaged        []string        // what could not be read
	texts          []int           // where each text of the slide begins in the outline
	indexed        bool
	inOutline      bool // the text being read is one of the outline's
	number         int  // the slide's number, as the presentation counts
	hf             headFoot
	styles         map[int][]paraStyle // of the slide's master, by kind of text
}

// fieldAt is what a field of a text shows, at the character it stands at.
type fieldAt struct {
	at int
	v  string
}

// link is a range of a text that leads somewhere.
type link struct {
	from, to int // in characters of the text
	href     string
}

// openLink is a link of the paragraph being read: the characters it
// covers there, and its span in the builder while it is open.
type openLink struct {
	from, to int
	href     string
	span     blocktext.Span
	opened   bool
}

// linksAt closes the links that end at character j and opens those that
// start there, after handing the builder the text gathered so far. It
// returns buf emptied if it handed it over.
func (s *slideReader) linksAt(buf []byte, open []openLink, j int) []byte {
	flushed := false
	flush := func() {
		if !flushed {
			s.bt.Append(buf, blocktext.Keep)
			buf, flushed = buf[:0], true
		}
	}
	for k := range open {
		if l := &open[k]; l.opened && l.to == j {
			flush()
			s.bt.Close(l.span)
			l.opened = false
		}
	}
	for k := range open {
		if l := &open[k]; l.from == j {
			flush()
			l.span, l.opened = s.bt.Open(gofastcore.Span{Href: l.href}), true
		}
	}
	return buf
}

// charRun is what a run of the styles says of the fonts of its characters.
type charRun struct {
	count     int
	font, sym int // by number; -1 where the run does not say
	ext       int // which entry of the PowerPoint 2000 extension is its
}

// text reads a text out of the records that hold it: a header that says
// what kind it is, the characters in 16 bits or in bytes, the styles of
// its paragraphs and characters, what stands for the fields in it, and
// where it leads.
func (s *slideReader) text(recs []byte, it *item) {
	var units []uint16
	var style []byte
	// What the fields of the text show, by the character each stands at:
	// few, kept in the reader's slice and looked up in order.
	meta := s.meta[:0]
	var links []link
	href := ""
	have := false   // the text's characters were read
	headed := false // its header was read
	// An action that is active content is counted once for each link:
	// a link the file writes in several runs, each with an InteractiveInfo
	// and its range, the ranges one after the other and the actions the
	// same, is one, as go-fast-ooxml counts consecutive runs with the
	// same action and target as one. pending is the action read and not
	// yet counted, last the active link counted last.
	// What an active action would run is given as text (action);
	// one whose target is not text is counted as unread content too.
	var pending, last struct {
		key    string        // the records of the action
		rec    officeart.Rec // the action
		line   string        // what it would run, as text
		rm     clean.Counts  // what cleaning line counted
		to     int           // where its range ends
		active bool
		set    bool
	}
	// given is the block given for the link counted last, or -1: a link
	// written in several runs is one block, whose place runs from the
	// first run's action to the last's.
	given := -1
	count := func(from, to int) {
		if pending.set && pending.active {
			if !last.set || last.key != pending.key || last.to != from || from < 0 {
				s.programs++
				given = -1
				if pending.line == "" {
					s.targets++
				} else {
					given = s.give(pending.line, pending.rec, pending.rm)
				}
			} else if given >= 0 {
				s.d.extendLoc(&s.actions[given].Loc, pending.rec)
			}
			last = pending
			last.to, last.set = to, from >= 0
		}
		pending.set = false
	}
	defer count(-1, -1)
	field := func(r officeart.Rec, v string) {
		if len(r.Body) >= 4 && !s.asWritten {
			at := int(int32(le.Uint32(r.Body)))
			// A second field at one character takes the first's place.
			for k := range meta {
				if meta[k].at == at {
					meta[k].v = v
					return
				}
			}
			meta = append(meta, fieldAt{at, v})
		}
	}
	for {
		r, rest, ok := officeart.Next(recs)
		if !ok {
			break
		}
		recs = rest
		switch r.Type {
		case rtTextHeaderAtom:
			// A text begins with its header and ends at the next: a text
			// with no characters (an empty title in the outline) ends
			// there too, and does not take the next text's.
			if headed {
				recs = nil // the next text
				break
			}
			headed = true
			if len(r.Body) >= 4 {
				it.textKind = int(le.Uint32(r.Body))
			}
		case rtTextCharsAtom:
			units = make([]uint16, len(r.Body)/2)
			for i := range units {
				units[i] = le.Uint16(r.Body[2*i:])
			}
			have = true
		case rtTextBytesAtom:
			units = make([]uint16, len(r.Body))
			for i, b := range r.Body {
				units[i] = uint16(b)
			}
			have = true
		case rtStyleTextPropAtom:
			style = r.Body
		case rtSlideNumberMC:
			field(r, strconv.Itoa(s.number))
		case rtFooterMC:
			field(r, s.hf.footer)
		case rtHeaderMC:
			field(r, s.hf.header)
		case rtGenericDateMC:
			field(r, s.hf.date)
		case rtDateTimeMC, rtRTFDateTimeMC:
			// The date of the day the slide is shown: the file holds none.
			field(r, "")
		case rtInteractiveInfo:
			count(-1, -1) // an action with no range of its own
			var active bool
			var line string
			var rm clean.Counts
			href, active, line, rm = s.action(r)
			pending.key, pending.rec, pending.line, pending.rm, pending.active, pending.set = string(r.Body), r, line, rm, active, true
		case rtTxInteractiveInfo:
			if len(r.Body) >= 8 {
				count(int(int32(le.Uint32(r.Body))), int(int32(le.Uint32(r.Body[4:]))))
			} else {
				count(-1, -1)
			}
			if len(r.Body) >= 8 && href != "" && len(links) < 1<<12 {
				links = append(links, link{int(int32(le.Uint32(r.Body))), int(int32(le.Uint32(r.Body[4:]))), href})
			}
			href = ""
		case rtOutlineTextRef:
			// The text is in the outline of the presentation: the text
			// with this number among the slide's.
			// A text of the outline names no other.
			if len(r.Body) >= 4 && !s.inOutline {
				if seg := s.outline(int(int32(le.Uint32(r.Body)))); seg != nil {
					s.inOutline = true
					s.text(seg, it)
					s.inOutline = false
					it.autos = s.d.outline9[outlineKey{s.ref.id, it.textKind}]
					return
				}
			}
		}
		if recs == nil {
			break
		}
	}
	s.meta = meta
	if !have {
		return
	}
	it.fields = it.fields || len(meta) > 0
	slices.SortFunc(meta, func(a, b fieldAt) int { return cmp.Compare(a.at, b.at) })
	next := 0 // the field of meta at or after the character being read
	if s.d.opts == nil || !s.d.opts.Spans {
		links = nil
	}
	// The paragraphs: the text is cut at paragraph marks; each run of the
	// styles says the level of so many characters, and each run after
	// those the fonts of so many.
	levels, rest := paraStyles(style, len(units)+1)
	chars := charRuns(rest, len(units)+1)
	start := 0
	run, left := 0, 0
	if len(levels) > 0 {
		left = levels[0].count
	}
	cr, crLeft := 0, 0
	if len(chars) > 0 {
		crLeft = chars[0].count
	}
	var buf []byte
	// The paragraph's text is built by the builder all the go-fast
	// libraries share, which keeps the place of a link through what
	// cleaning does to the text. The characters are gathered in buf and
	// handed over where a link starts or ends, and at the paragraph's end.
	bt := &s.bt
	bt.Flags = clean.Ligatures
	var open []openLink // the links of the paragraph
	for i := 0; i <= len(units); i++ {
		if i < len(units) && units[i] != 0x0D {
			continue
		}
		// What cleaning counts from here on is the paragraph's: text is
		// handed to the builder where a link starts or ends too (linksAt).
		before := warn.Built(bt)
		p := para{font: -1}
		if run < len(levels) {
			p.level, p.bullet, p.mark, p.font = levels[run].level, levels[run].bullet, levels[run].mark, levels[run].font
		}
		// The fonts the master gives the paragraph's level, for the runs
		// that name none.
		base, baseSym := -1, -1
		if m, ok := s.masterOf(it.textKind, it.placeholder, p.level); ok {
			base, baseSym = m.chFont, m.chSym
		}
		buf = buf[:0]
		bt.Reset()
		open = open[:0]
		for _, l := range links {
			if from, to := max(l.from, start), min(l.to, i); from < to {
				open = append(open, openLink{from: from, to: to, href: l.href})
			}
		}
		var high rune
		p.ext = -1
		filled := false // the paragraph has a field
		for j := start; j < i; j++ {
			for crLeft == 0 && cr < len(chars) {
				if cr++; cr < len(chars) {
					crLeft = chars[cr].count
				}
			}
			font, sym := base, baseSym
			if cr < len(chars) {
				crLeft--
				if p.ext < 0 {
					p.ext = chars[cr].ext
				}
				if chars[cr].font >= 0 {
					font = chars[cr].font
				}
				if chars[cr].sym >= 0 {
					sym = chars[cr].sym
				}
			}
			if len(open) > 0 {
				buf = s.linksAt(buf, open, j)
			}
			for next < len(meta) && meta[next].at < j {
				next++
			}
			if next < len(meta) && meta[next].at == j {
				buf = append(buf, meta[next].v...)
				high, filled = 0, true
				continue
			}
			r := rune(units[j])
			switch {
			case r == 0x0B:
				buf = append(buf, '\n')
			case r == 0x09:
				buf = append(buf, '\t')
			case r < 0x20 || r == 0x7F:
			case r >= 0xD800 && r < 0xDC00:
				high = r
				continue
			case r >= 0xDC00 && r < 0xE000:
				if high != 0 {
					buf = utf8.AppendRune(buf, 0x10000+(high-0xD800)<<10+(r-0xDC00))
				}
			default:
				// A character of a symbol font is a code of that font.
				f := s.d.symbol(font)
				if r >= 0xF000 && s.d.symbol(sym) != symbol.None {
					f = s.d.symbol(sym)
				}
				if f != symbol.None {
					if code, ok := symbol.Code(r); ok {
						if t, ok := f.Rune(code); ok {
							r = t
						} else {
							r = utf8.RuneError
						}
					}
				}
				buf = utf8.AppendRune(buf, r)
			}
			high = 0
		}
		// The paragraph's mark is a character of the runs too.
		for crLeft == 0 && cr < len(chars) {
			if cr++; cr < len(chars) {
				crLeft = chars[cr].count
			}
		}
		if cr < len(chars) {
			crLeft--
		}
		if len(open) > 0 {
			buf = s.linksAt(buf, open, i)
		}
		bt.Append(buf, blocktext.Keep)
		text, spans, _ := bt.Finish()
		counts := warn.Since(bt, before)
		p.text = text
		if text == "" {
			s.cleaned.Add(counts) // nothing is left of it: no block gives it
		} else {
			it.counted(len(it.paras), counts)
			// Where the text leads.
			if len(spans) > 0 {
				p.spans = append([]gofastcore.Span(nil), spans...)
			}
			it.paras = append(it.paras, p)
		}
		if text != "" || filled {
			it.lines++
		}
		// The characters of the paragraph, its mark among them, are taken
		// from the runs of the styles.
		for n := i - start + 1; n > 0 && run < len(levels); {
			k := min(n, left)
			n, left = n-k, left-k
			if left == 0 {
				run++
				if run < len(levels) {
					left = levels[run].count
				}
			}
		}
		start = i + 1
	}
}

// textAgain reads again, for a slide or a notes page, a text of a master
// or of the notes master whose fields the page fills in. Its actions were
// counted, and given, when the master was read, once.
func (s *slideReader) textAgain(recs []byte, it *item) {
	n, m := s.programs, s.targets
	s.again = true
	s.text(recs, it)
	s.programs, s.targets, s.again = n, m, false
}

// give gives what an action would run (line, from action) as a code
// block stored as a macro, without a language, as go-fast-pdf gives
// what a Launch action would start, with the place of the action's
// record (rec) in the stream: a block for each record, so that each
// block traces to its source, however many actions run the same, and a
// record read twice once. It returns the block's index in actions, or
// -1. cleaned is what cleaning line counted.
func (s *slideReader) give(line string, rec officeart.Rec, cleaned clean.Counts) int {
	if s.again {
		return -1
	}
	loc := s.d.recordLoc(rec)
	if loc.Length > 0 {
		if s.given[loc.Offset] {
			return -1
		}
		if s.given == nil {
			s.given = map[int64]bool{}
		}
		s.given[loc.Offset] = true
	}
	s.actions = append(s.actions, actionBlock{gofastcore.Block{Kind: gofastcore.KindCode, Text: line,
		Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredMacro}, Loc: loc}, cleaned, -1})
	return len(s.actions) - 1
}

// actionBlock is what an action would run, as a block, and what cleaning
// its text counted.
type actionBlock struct {
	gofastcore.Block
	cleaned clean.Counts
	// placeholder is the kind of placeholder of the shape whose action
	// it is, or -1.
	placeholder int
}

// The kinds of link (hyperlinkType, [MS-PPT] 2.13.17 LinkToEnum) of an
// action that opens a file: another presentation ("Hyperlink to: Other
// PowerPoint Presentation", ppaction://hlinkpres in a .pptx file) or a
// file of another kind ("Other File", ppaction://hlinkfile). A file is
// opened by the program that opens its kind, and so may run what it
// holds: active content, as go-fast-ooxml counts both.
const (
	linkToPresentation = 0x09
	linkToFile         = 0x0A
)

// inPresentation reports whether a kind of link leads to a place in the
// presentation itself: the next, previous, first or last slide, a custom
// show, a slide by its number. Such a link has no address: the entry of
// the links it names holds only the name of the slide it leads to (its
// title), as go-fast-ooxml gives no address for a jump within a .pptx
// file.
func inPresentation(linkTo byte) bool {
	switch linkTo {
	case 0x00, 0x01, 0x02, 0x03, 0x06, 0x07:
		return true
	}
	return false
}

// The actions of InteractiveInfoAtom that are read ([MS-PPT]
// InteractiveInfoActionEnum).
const (
	actionMacro     = 0x01 // II_MacroAction: a macro is run
	actionProgram   = 0x02 // II_RunProgramAction: a program is run
	actionHyperlink = 0x04 // II_HyperlinkAction: a link is followed
	actionOLE       = 0x05 // II_OLEAction: a verb of an embedded object is run
)

// action reads what a click does (InteractiveInfo, [MS-PPT] 2.8.13 and
// 2.8.14): it says whether it starts a program, opens a file or runs a
// macro (active: the caller counts it), and returns the address of one
// that follows a link, one that opens a file among them, and, for one
// that is active, what it would run as a line of text (line; "" where
// that is not text). An object's verb (open it, edit it, play it) is
// run by the program that made the object, and so is active content, as
// go-fast-ooxml counts ppaction://ole.
//
// The lines, as go-fast-pdf words what a Launch action would start:
// "Action run macro: " and the macro's name, "Action start program: "
// and the program (each the MacroNameAtom of the action), "Action OLE
// verb: " and the verb's number (oleVerb), "Action open file: " and the
// address of a link to a file or another presentation. cleaned is what
// cleaning the line counted.
func (s *slideReader) action(r officeart.Rec) (href string, active bool, line string, cleaned clean.Counts) {
	var act, verb byte
	name, named := "", false
	officeart.Walk(r.Body, func(c officeart.Rec, _ int) bool {
		switch {
		case c.Type == rtInteractiveInfoAtom && len(c.Body) >= 9:
			act = c.Body[8]
			if len(c.Body) >= 10 {
				verb = c.Body[9]
			}
			switch act {
			case actionMacro, actionProgram, actionOLE:
				active = true
			case actionHyperlink:
				switch {
				case len(c.Body) < 13:
					href = s.d.links[le.Uint32(c.Body[4:])]
				case inPresentation(c.Body[12]):
				default:
					href = s.d.links[le.Uint32(c.Body[4:])]
					if c.Body[12] == linkToFile || c.Body[12] == linkToPresentation {
						active = true
					}
				}
			}
		case c.Type == rtCString && c.Inst == 2:
			// MacroNameAtom: the macro's name, or the program's.
			name, cleaned = clean.StringCounts([]byte(wide(c.Body)), clean.Trim)
			named = true
		}
		return true
	})
	if !active {
		return href, false, "", clean.Counts{}
	}
	switch act {
	case actionMacro:
		if named && name != "" {
			line = "Action run macro: " + name
		}
	case actionProgram:
		if named && name != "" {
			line = "Action start program: " + name
		}
	case actionOLE:
		line = "Action OLE verb: " + strconv.Itoa(int(verb))
	case actionHyperlink:
		if href != "" {
			line = "Action open file: " + href
		}
	}
	if line == "" {
		cleaned = clean.Counts{}
	}
	return href, true, line, cleaned
}

// charRuns reads the character runs of a StyleTextPropAtom, which follow
// its paragraph runs: for each, how many characters, and the fonts its
// mask says follow.
func charRuns(b []byte, total int) []charRun {
	var out []charRun
	for covered := 0; covered < total && len(b) >= 8 && len(out) < 1<<16; {
		cr := charRun{count: int(le.Uint32(b))}
		if cr.count <= 0 {
			break
		}
		var ok bool
		if b, cr.font, cr.sym, cr.ext, ok = readCF(b[8:], le.Uint32(b[4:])); !ok {
			break
		}
		covered += cr.count
		out = append(out, cr)
	}
	return out
}

// outline returns the records of the text with the given number among
// those the outline keeps for the slide.
func (s *slideReader) outline(index int) []byte {
	if !s.indexed {
		// Where each text begins, found once for the slide.
		s.indexed = true
		for b := s.ref.outline; ; {
			r, rest, ok := officeart.Next(b)
			if !ok {
				break
			}
			if r.Type == rtTextHeaderAtom {
				s.texts = append(s.texts, len(s.ref.outline)-len(b))
			}
			b = rest
		}
	}
	if index < 0 || index >= len(s.texts) {
		return nil
	}
	return s.ref.outline[s.texts[index]:]
}

// paraStyle is what a run of the styles says of its paragraphs.
type paraStyle struct {
	count  int
	level  int
	bullet int8
	mark   string
	font   int // the bullet's font, by number; -1 where it does not say
	// The fonts of the characters, which a master's style gives.
	chFont, chSym int
}

// readPF reads the properties of paragraphs that a mask says follow
// ([MS-PPT] 2.9.20, TextPFException), in the order the format gives them,
// into ps, and returns what follows them.
func readPF(b []byte, mask uint32, ps *paraStyle) (rest []byte, ok bool) {
	ok = true
	take := func(n int) []byte {
		if !ok || len(b) < n {
			ok = false
			return nil
		}
		v := b[:n]
		b = b[n:]
		return v
	}
	field := func(bit uint32, n int) []byte {
		if mask&bit == 0 {
			return nil
		}
		return take(n)
	}
	if flags := field(0x000F, 2); flags != nil && mask&0x0001 != 0 {
		ps.bullet = -1
		if le.Uint16(flags)&0x0001 != 0 {
			ps.bullet = 1
		}
	}
	if ch := field(0x0080, 2); ch != nil {
		if r := rune(le.Uint16(ch)); r >= 0x20 && (r < 0xD800 || r > 0xDFFF) {
			ps.mark = string(r)
		}
	}
	if f := field(0x0010, 2); f != nil {
		ps.font = int(le.Uint16(f))
	}
	field(0x0040, 2) // the bullet's size
	field(0x0020, 4) // its colour
	field(0x0800, 2) // alignment
	field(0x1000, 2) // line spacing
	field(0x2000, 2) // space before
	field(0x4000, 2) // space after
	field(0x0100, 2) // left margin
	field(0x0400, 2) // indent
	field(0x8000, 2) // the size of a tab
	if tabs := field(0x100000, 2); tabs != nil {
		take(4 * int(le.Uint16(tabs)))
	}
	field(0x10000, 2)  // the alignment of fonts
	field(0xE0000, 2)  // wrapping
	field(0x200000, 2) // the direction of the text
	return b, ok
}

// readCF reads the properties of characters that a mask says follow
// ([MS-PPT] 2.9.14, TextCFException): the font, and the font of symbols,
// by number, -1 where it names none.
func readCF(b []byte, mask uint32) (rest []byte, font, sym, ext int, ok bool) {
	font, sym = -1, -1
	if mask&0xFFFF != 0 {
		if len(b) < 2 {
			return nil, -1, -1, 0, false
		}
		ext = int(le.Uint16(b)>>10) & 0xF // among the style flags
		b = b[2:]
	}
	for _, f := range []struct {
		bit  uint32
		size int
		to   *int
	}{{0x10000, 2, &font}, {0x200000, 2, nil}, {0x400000, 2, nil}, {0x800000, 2, &sym}, {0x20000, 2, nil}, {0x40000, 4, nil}, {0x80000, 2, nil}} {
		if mask&f.bit == 0 {
			continue
		}
		if len(b) < f.size {
			return nil, -1, -1, 0, false
		}
		if f.to != nil {
			*f.to = int(le.Uint16(b))
		}
		b = b[f.size:]
	}
	return b, font, sym, ext, true
}

// masterStyles reads the styles a master gives the levels of one kind of
// text (TxMasterStyleAtom, [MS-PPT] 2.9.35): for each level, the
// properties of its paragraphs and of its characters. A level takes from
// the level before it what it does not say itself, or from the same
// level of base, the styles of the kind of text this kind follows: the
// kinds of body text follow the body, the centred title the title. kind
// is the kind of text, which the record's instance gives.
func masterStyles(b []byte, kind int, base []paraStyle) []paraStyle {
	if len(b) < 2 {
		return base
	}
	n := int(le.Uint16(b))
	b = b[2:]
	var out []paraStyle
	for i := 0; i < n && i < 9; i++ {
		ps := paraStyle{font: -1, chFont: -1, chSym: -1}
		switch {
		case i < len(base):
			ps = base[i]
		case i > 0:
			ps = out[i-1]
		}
		if kind >= 5 {
			if len(b) < 2 {
				break
			}
			b = b[2:] // the level's number
		}
		if len(b) < 4 {
			break
		}
		mask := le.Uint32(b)
		var ok bool
		if b, ok = readPF(b[4:], mask, &ps); !ok || len(b) < 4 {
			break
		}
		var font, sym int
		if b, font, sym, _, ok = readCF(b[4:], le.Uint32(b)); !ok {
			break
		}
		if font >= 0 {
			ps.chFont = font
		}
		if sym >= 0 {
			ps.chSym = sym
		}
		out = append(out, ps)
	}
	return out
}

// paraStyles reads the paragraph runs of a StyleTextPropAtom ([MS-PPT]
// 2.9.44): for each, how many characters, their level, and the
// properties its mask says follow. total is the characters of the text
// and its end; the runs are read until they cover it. A run that does
// not fit ends the reading: what was read is used.
func paraStyles(b []byte, total int) (runs []paraStyle, rest []byte) {
	var out []paraStyle
	for covered := 0; covered < total && len(b) >= 10 && len(out) < 1<<16; {
		ps := paraStyle{count: int(le.Uint32(b)), level: int(le.Uint16(b[4:])), font: -1}
		mask := le.Uint32(b[6:])
		if ps.count <= 0 || ps.level > 8 {
			break
		}
		var ok bool
		if b, ok = readPF(b[10:], mask, &ps); !ok {
			return out, nil
		}
		covered += ps.count
		out = append(out, ps)
	}
	return out, b
}

// shapes reads the shapes of a drawing into items: each shape's place,
// its placeholder, its text, the picture it shows.
func (s *slideReader) shapes(drawing []byte) []item {
	var items []item
	// A group of shapes has a space of coordinates of its own: its
	// shapes say where they are in it, and the group where it is on the
	// slide.
	type group struct {
		inner, outer rect
		ok           bool
		table        bool
		name         string  // of a table: the name the file gives the group
		hidden       bool    // the group, or one it is in, is hidden
		first        int     // the index of its first item
		unit         int     // the top-level group it is, or is in
		turned       float64 // degrees clockwise, by itself and the groups it is in
	}
	var groups []group
	units := 0 // the top-level shapes and groups met
	var walk func(b []byte, depth int)
	walk = func(b []byte, depth int) {
		for {
			r, rest, ok := officeart.Next(b)
			if !ok {
				return
			}
			b = rest
			switch r.Type {
			case officeart.DgContainer:
				walk(r.Body, depth)
			case officeart.SpgrContainer:
				if depth >= officeart.MaxDepth {
					s.lost.Add(warn.CapGroupDepth, 1)
					continue
				}
				ng := group{first: len(items)}
				if len(groups) <= 1 {
					// The drawing's group, or a group in it and in no
					// other: a top-level group is a unit of its own.
					units++
					ng.unit = units
				} else {
					ng.unit = groups[len(groups)-1].unit
				}
				groups = append(groups, ng)
				walk(r.Body, depth+1)
				g := groups[len(groups)-1]
				groups = groups[:len(groups)-1]
				if g.table && len(items) > g.first {
					// A table: the texts of its cells, by where they are.
					t := tableOf(items[g.first:])
					t.name, t.unit = g.name, g.unit
					if s.inMaster || s.onNotes {
						t.rec = s.d.recordPlace(r)
					}
					if t.rows != nil {
						items = append(items[:g.first], t)
					}
				}
			case officeart.SpContainer:
				if len(items) >= warn.MaxSlideShapes {
					s.lost.Add(warn.CapSlideShapes, 1)
					continue
				}
				it := item{placeholder: -1, textKind: -1}
				if s.inMaster || s.onNotes {
					it.rec = s.d.recordPlace(r)
				}
				acted := len(s.actions) // the shape's actions start here
				if len(groups) <= 1 {
					units++
					it.unit = units
				} else {
					it.unit = groups[len(groups)-1].unit
				}
				// The shape's properties, in the reader's Props: one
				// shape's at a time.
				props := &s.props
				props.Reset()
				isGroup := false
				var lies officeart.Lies
				var own []auto // the automatic numbers of the shape's own text
				var child rect
				hasChild := false
				clicked := false     // the shape says what a click on it does
				shapeActive := false // what a click on it or the mouse over it does is active content
				notText := false     // what one of those actions would run is not text
				officeart.Walk(r.Body, func(c officeart.Rec, _ int) bool {
					switch c.Type {
					case officeart.Sp:
						lies.Flags = officeart.Flags(c.Body)
					case 0xF009: // the group's own coordinates
						if len(c.Body) >= 16 && len(groups) > 0 {
							g := &groups[len(groups)-1]
							g.inner = rect{float64(int32(le.Uint32(c.Body))), float64(int32(le.Uint32(c.Body[4:]))),
								float64(int32(le.Uint32(c.Body[8:]))), float64(int32(le.Uint32(c.Body[12:])))}
							isGroup = true
						}
					case officeart.OPT, officeart.SecondaryOPT, officeart.TertiaryOPT:
						props.ReadProps(c.Inst, c.Body)
					case officeart.ClientAnchor:
						// Top, left, right and bottom, in units of 576 to
						// the inch.
						if len(c.Body) >= 8 {
							it.at = rect{float64(int16(le.Uint16(c.Body[2:]))) / 8, float64(int16(le.Uint16(c.Body))) / 8,
								float64(int16(le.Uint16(c.Body[4:]))) / 8, float64(int16(le.Uint16(c.Body[6:]))) / 8}
							it.placed = true
						}
					case officeart.ChildAnchor:
						if len(c.Body) >= 16 {
							child = rect{float64(int32(le.Uint32(c.Body))), float64(int32(le.Uint32(c.Body[4:]))),
								float64(int32(le.Uint32(c.Body[8:]))), float64(int32(le.Uint32(c.Body[12:])))}
							hasChild = true
						}
					case officeart.ClientData:
						officeart.Walk(c.Body, func(p officeart.Rec, _ int) bool {
							if p.Type == rtPlaceholderAtom && len(p.Body) >= 5 {
								it.placeholder = int(p.Body[4])
							}
							if p.Type == rtExObjRefAtom && len(p.Body) >= 4 {
								it.object = s.d.byRef[le.Uint32(p.Body)]
								it.media = s.d.media[le.Uint32(p.Body)]
							}
							if p.Type == rtInteractiveInfo {
								// What a click on the shape does
								// (instance 0; 1 is what the mouse
								// passing over it does). An action of
								// the shape that is active content is
								// counted once for the shape, whether
								// a click, the mouse passing over it, or
								// both do one, as go-fast-ooxml counts
								// it. What each would run is given as
								// text; the shape's actions are counted
								// as unread content once if one of
								// them names its target by other than
								// text.
								href, active, line, rm := s.action(p)
								shapeActive = shapeActive || active
								if active && line == "" {
									notText = true
								} else if active {
									s.give(line, p, rm)
								}
								if p.Inst == 0 {
									clicked = true
									if !active {
										it.href = href
									}
								}
								return false
							}
							return true
						})
						binaryTags(c.Body, func(t officeart.Rec) {
							if t.Type == rtStyleTextProp9 && own == nil {
								own = autos(t.Body)
							}
						})
						return false
					case officeart.ClientTextbox:
						it.raw = c.Body
						s.text(c.Body, &it)
						return false
					}
					return true
				})
				// Whose actions they are: a placeholder's or a shape's of
				// its own (on a master: on no slide, or on those that show
				// it).
				for k := acted; k < len(s.actions); k++ {
					s.actions[k].placeholder = it.placeholder
				}
				if shapeActive {
					s.programs++
					if notText {
						s.targets++
					}
				}
				lies.Read(props)
				if isGroup {
					// The group's own shape: where the group is, how far
					// it is turned, and whether it is a table.
					g := &groups[len(groups)-1]
					if g.turned = lies.Degrees(); len(groups) > 1 {
						g.turned += groups[len(groups)-2].turned
					}
					g.outer, g.ok = it.at, it.placed
					// A hidden group hides the shapes in it.
					g.hidden = props.Hidden() || len(groups) > 1 && groups[len(groups)-2].hidden
					if hasChild && len(groups) > 1 {
						if up := groups[len(groups)-2]; up.ok {
							g.outer, g.ok = mapRect(child, up.inner, up.outer), true
						}
					}
					if v, ok := props.Value(0x039F); ok && v&1 != 0 {
						g.table = true
						g.name = props.String(officeart.PropShapeName)
					}
					continue
				}
				if hasChild && len(groups) > 0 {
					if g := groups[len(groups)-1]; g.ok {
						it.at, it.placed = mapRect(child, g.inner, g.outer), true
					}
				}
				if it.autos == nil {
					it.autos = own
				}
				if v, ok := props.Value(officeart.PropBlip); ok {
					by := 0.0
					if len(groups) > 0 {
						by = groups[len(groups)-1].turned
					}
					it.blip, it.shown = v, lies.Shown(by)
				}
				if !clicked {
					// A hyperlink of the drawing layer's own, as Word and
					// Excel keep it.
					it.href = clean.Address(props.Hyperlink())
				}
				if props.Linked() && !s.onNotes {
					// A picture linked to a file outside the
					// presentation: counted, and nothing is fetched.
					// Speaker's notes are text, as PowerPoint lets
					// them be: what a notes page links to is not
					// counted.
					s.linked++
				}
				it.hidden = props.Hidden() || len(groups) > 0 && groups[len(groups)-1].hidden
				if alt := props.String(officeart.PropDescription); alt != "" {
					var n clean.Counts
					it.alt, n = clean.StringCounts([]byte(alt), clean.Prose)
					it.counted(inAlt, n)
				}
				if word := props.String(officeart.PropUnicodeText); word != "" && len(it.paras) == 0 {
					text, n := clean.StringCounts([]byte(word), clean.Prose)
					if text != "" {
						it.counted(0, n)
						it.paras = []para{{text: text, font: -1}}
					}
				}
				// A text that is only fields has nothing to show until a
				// slide fills them in.
				// On a notes page, what is counted and not read too.
				if len(it.paras) > 0 || it.blip > 0 || it.fields || s.d.graphs[it.object] || s.d.equations[it.object] ||
					(s.onNotes || s.onPaper) && (it.object != 0 || it.media) {
					if len(items) == cap(items) && len(items) >= manyItems {
						// Room at once for all the rest can give. Grown
						// by append, a slide of 16,000 shapes took five
						// times the memory of its items, and held two
						// copies of them each time it grew.
						items = slices.Grow(items, max(min(shapesIn(drawing, 0), warn.MaxSlideShapes)-len(items), 1))
					}
					items = append(items, it)
				}
			default:
				if r.Container() && depth < officeart.MaxDepth {
					walk(r.Body, depth+1)
				}
			}
		}
	}
	walk(drawing, 0)
	return items
}

// manyItems is how many items a drawing gives before its shapes are counted,
// to make room for the rest at once.
const manyItems = 256

// leastShape is the length of the shortest shape that gives an item: one
// property in a record of its own, the picture the shape shows.
const leastShape = 8 + 6

// shapesIn counts the shapes of a drawing that are long enough to give an
// item (leastShape), from the headers of its records alone: a file cannot
// have room made for more items than its bytes could give.
func shapesIn(b []byte, depth int) (n int) {
	for {
		r, rest, ok := officeart.Next(b)
		if !ok {
			return n
		}
		b = rest
		switch {
		case r.Type == officeart.SpContainer:
			if len(r.Body) >= leastShape {
				n++
			}
		case r.Container() && depth < officeart.MaxDepth:
			n += shapesIn(r.Body, depth+1)
		}
	}
}

// isNote says whether an item of a notes page is one of its notes: not the
// date, the page's number, the picture of the slide, the header or the
// footer.
func isNote(it *item) bool {
	switch it.placeholder {
	case phMasterDate, phMasterNumber, phNotesSlideImage, phMasterNotesSlideImage, phMasterHeader, phMasterFooter:
		return false
	}
	return true
}

// arrange puts the items of a slide or a notes page (in the order of the
// drawing) in the order of reading, as go-fast-ooxml arranges the shapes
// of a slide, with go-fast-core's order: a top-level shape or group is one
// unit, at the box around what in it is read; the unit that holds the
// title (isTitle, nil for none) comes first, then the units in
// order.Sort's order (from the top down, left to right among those that
// start beside each other; what lies outside the page of size w by h
// after what is on it; what has no place last), and within a unit its
// items in the same order. Only the items keep accepts (nil for all) are
// arranged. It returns their indices in items, in order; the slice and
// its working space are the reader's, reused by the next call.
func (s *slideReader) arrange(items []item, keep func(*item) bool, w, h float64, isTitle func(*item) bool) []int {
	if cap(s.members) < len(items) {
		// Room for every item at once, kept for the next call.
		s.units, s.members, s.order = make([]order.Item, 0, len(items)), make([]order.Item, 0, len(items)), make([]int, 0, len(items))
	}
	units, members, out := s.units[:0], s.members[:0], s.order[:0]
	title := -1
	last := -1 // the unit of the last item taken
	boxed := false
	for j := range items {
		it := &items[j]
		if keep != nil && !keep(it) {
			continue
		}
		if len(units) == 0 || it.unit != last {
			if len(units) > 0 {
				u := &units[len(units)-1]
				u.End, u.Rank = len(members), order.Rank(u.Box, boxed, w, h)
			}
			units = append(units, order.Item{First: len(members)})
			last, boxed = it.unit, false
		}
		u := &units[len(units)-1]
		b := box(it.at)
		r := order.Rect{X0: b.X0, Y0: b.Y0, X1: b.X1, Y1: b.Y1}
		members = append(members, order.Item{Box: r, Rank: order.Rank(r, it.placed, w, h), First: j, End: j + 1})
		if it.placed {
			if !boxed {
				u.Box, boxed = r, true
			} else {
				u.Box = order.Rect{X0: min(u.Box.X0, r.X0), Y0: min(u.Box.Y0, r.Y0), X1: max(u.Box.X1, r.X1), Y1: max(u.Box.Y1, r.Y1)}
			}
		}
		if title < 0 && isTitle != nil && isTitle(it) {
			title = len(units) - 1
		}
	}
	if len(units) > 0 {
		u := &units[len(units)-1]
		u.End, u.Rank = len(members), order.Rank(u.Box, boxed, w, h)
	}
	s.units, s.members = units, members
	if len(members) < 2 {
		for _, m := range members {
			out = append(out, m.First)
		}
		s.order = out
		return out
	}
	emit := func(u order.Item) {
		inside := members[u.First:u.End]
		if len(inside) > 1 {
			order.Sort(inside)
		}
		for _, m := range inside {
			out = append(out, m.First)
		}
	}
	if title >= 0 {
		emit(units[title])
		units = append(units[:title], units[title+1:]...)
	}
	order.Sort(units)
	for _, u := range units {
		emit(u)
	}
	s.order = out
	return out
}

// mapRect puts a rectangle given in a group's coordinates on the slide.
func mapRect(r, inner, outer rect) rect {
	w, h := inner.x1-inner.x0, inner.y1-inner.y0
	if w <= 0 || h <= 0 {
		return outer
	}
	sx, sy := (outer.x1-outer.x0)/w, (outer.y1-outer.y0)/h
	return rect{outer.x0 + (r.x0-inner.x0)*sx, outer.y0 + (r.y0-inner.y0)*sy, outer.x0 + (r.x1-inner.x0)*sx, outer.y0 + (r.y1-inner.y0)*sy}
}

// tableOf makes a table of the cells of a group that is one: their
// texts, placed by their left edges and their tops.
func tableOf(cells []item) item {
	var xs, ys []float64
	var at rect
	n := 0
	for _, c := range cells {
		if len(c.paras) == 0 || !c.placed {
			continue
		}
		xs, ys = append(xs, c.at.x0), append(ys, c.at.y0)
		if n == 0 {
			at = c.at
		} else {
			at = rect{min(at.x0, c.at.x0), min(at.y0, c.at.y0), max(at.x1, c.at.x1), max(at.y1, c.at.y1)}
		}
		n++
	}
	if n == 0 {
		return item{}
	}
	uniq := func(v []float64) []float64 {
		sort.Float64s(v)
		out := v[:0]
		for i, x := range v {
			if i == 0 || x-out[len(out)-1] > 0.5 {
				out = append(out, x)
			}
		}
		return out
	}
	xs, ys = uniq(xs), uniq(ys)
	if len(xs)*len(ys) > 1<<16 {
		return item{}
	}
	find := func(v []float64, x float64) int {
		i := sort.Search(len(v), func(i int) bool { return v[i] > x+0.5 })
		return max(i-1, 0)
	}
	// The text of each cell is that of every shape that lies in it, one
	// after another on lines of their own. The texts are gathered and
	// then joined once: shapes can lie in one cell by the thousand.
	texts := make([][]string, len(ys)*len(xs))
	// A cell is text without parts, so it is declared hidden as a whole
	// when the text of any shape in it is.
	var hidden []bool
	shown := false
	for _, c := range cells {
		if len(c.paras) == 0 || !c.placed {
			continue
		}
		var parts []string
		for _, p := range c.paras {
			parts = append(parts, p.text)
		}
		at := find(ys, c.at.y0)*len(xs) + find(xs, c.at.x0)
		// A shape with no text before the first that has some adds no
		// line.
		if text := strings.Join(parts, "\n"); text != "" || len(texts[at]) > 0 {
			texts[at] = append(texts[at], text)
			if text != "" {
				if c.hidden {
					if hidden == nil {
						hidden = make([]bool, len(texts))
					}
					hidden[at] = true
				} else {
					shown = true
				}
			}
		}
	}
	rows := make([][]string, len(ys))
	for i := range rows {
		rows[i] = make([]string, len(xs))
		for k := range rows[i] {
			rows[i][k] = strings.Join(texts[i*len(xs)+k], "\n")
		}
	}
	t := item{at: at, placed: true, placeholder: -1, textKind: -1, rows: rows}
	for i := range cells {
		for _, c := range cells[i].counts {
			if c.at != inAlt && cells[i].placed {
				t.counted(find(ys, cells[i].at.y0), c.n)
			}
		}
	}
	switch {
	case hidden == nil:
	case !shown:
		t.hidden = true // every text of the table is a hidden shape's
	default:
		for i, h := range hidden {
			if h {
				t.cells = append(t.cells, gofastcore.DisplayCells{Row: i / len(xs), Col: i % len(xs), RowSpan: 1, ColSpan: 1, Display: gofastcore.DisplayHidden})
			}
		}
	}
	return t
}

// drawingOf returns the records of the drawing of a slide or a notes
// page.
func drawingOf(container officeart.Rec) (drawing []byte) {
	b := container.Body
	for {
		r, rest, ok := officeart.Next(b)
		if !ok {
			return drawing
		}
		if r.Type == rtPPDrawing {
			drawing = r.Body
		}
		b = rest
	}
}

// slide reads the slide with the given index.
func (d *Deck) slide(ctx context.Context, index int) *unit.Result {
	ref := &d.slides[index]
	s := &slideReader{d: d, ctx: ctx, room: gofastcore.TextBudgetFrom(ctx), ref: ref}
	part := gofastcore.Part{Kind: gofastcore.PartSlide, Number: index + 1, Width: d.width, Height: d.height}
	container, ok := d.object(ref.persist)
	if !ok || container.Type != rtSlide {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the presentation lists the slide but does not contain it")
		part.Finish()
		return &unit.Result{Part: part}
	}
	// The slide's own records: which notes page is its, and whether it
	// is hidden.
	notesID, masterID := uint32(0), uint32(0)
	hiddenSlide, title := false, false // title: the slide's layout is that of a title slide
	follows := false                   // the slide shows the shapes of its master
	s.number, s.hf = d.first+index, d.slideHF
	var comments []commentBlock
	officeart.Walk(container.Body, func(r officeart.Rec, depth int) bool {
		switch r.Type {
		case rtSlideAtom:
			if len(r.Body) >= 20 {
				masterID, notesID = le.Uint32(r.Body[12:]), le.Uint32(r.Body[16:])
				title = le.Uint32(r.Body) == 0
			}
			if len(r.Body) >= 22 {
				follows = le.Uint16(r.Body[20:])&1 != 0
			}
		case rtHeadersFooters:
			s.hf = readHeadFoot(r)
			return false
		case rtSlideShowInfo:
			if len(r.Body) >= 12 {
				hiddenSlide = le.Uint16(r.Body[10:])&0x0004 != 0
			}
		case rtPPDrawing:
			return false
		case rtComment10:
			if b, ok := s.comment(r); ok {
				comments = append(comments, b)
			}
			return false
		}
		return true
	})
	if hiddenSlide {
		part.Display = gofastcore.DisplayHidden
	}
	m := d.masters[masterID]
	if m == nil {
		m = d.masters[0] // the first master
	}
	s.styles = m.styles
	// The order of reading: the title, then the rest as go-fast-ooxml
	// reads a slide (arrange).
	isTitle := func(it *item) bool {
		return it.placeholder == phTitle || it.placeholder == phCenterTitle || it.placeholder == phVertTitle
	}
	items := s.shapes(drawingOf(container))
	// The date, the footer and the slide's number the master puts on the
	// slide where it has no shapes of its own for them, in the master's
	// words with what the slide puts in their fields, read in their place
	// among the slide's shapes, as a .pptx slide's own are. One the slide
	// does not show (its headers and footers, or the presentation's, say
	// so; or a title slide where the presentation shows none) is given
	// all the same, declared hidden, as go-fast-ooxml and go-fast-odf
	// give what a slide switches off.
	var footActs []shownActs
	own := map[int]bool{}
	for i := range items {
		own[items[i].placeholder] = true
	}
	units := len(items) + 1 // past the units of the slide's shapes
	for i := range m.foot {
		f := &m.foot[i]
		shown := map[int]uint16{phMasterDate: 0x01, phMasterNumber: 0x08, phMasterFooter: 0x20}[f.placeholder]
		if own[f.placeholder] || f.raw == nil {
			continue
		}
		it := item{at: f.at, placed: f.placed, placeholder: f.placeholder, textKind: -1, rec: f.rec, unit: units + i,
			hidden: f.hidden || s.hf.flags&shown == 0 || title && d.omitTitle}
		s.textAgain(f.raw, &it)
		if len(it.paras) == 0 && !s.take(gofastcore.BlockCost) {
			break // what comes to nothing is paid for, as a master's text is
		}
		items = append(items, it)
		footActs = append(footActs, shownActs{m.footActs[f.placeholder], it.hidden})
	}
	// Room at once for the most blocks the slide is given: those of its
	// shapes and of what its master puts on it, and those that follow
	// its notes (after): its comments and what actions would run. Those
	// of its notes page are made room for when it is read (notes).
	after := len(comments) + m.actBlocks
	for _, a := range footActs {
		after += len(a.acts)
	}
	if index == 0 {
		after += d.paperBlocks(d.handout, [2]bool{}, d.handoutActs, true)
	}
	follow := 0
	if follows {
		follow = 1
	}
	n := after + len(s.actions) + m.blocks[follow]
	for i := range items {
		n += d.blocks(&items[i], true, false)
	}
	s.grow(&part, n)
	for _, k := range s.arrange(items, nil, d.width, d.height, isTitle) {
		it := &items[k]
		if s.cut || ctx.Err() != nil {
			break
		}
		s.emit(&part, it, isTitle(it))
	}
	// What the slide's master puts on it: the text, the pictures and the
	// tables of its own, at the head or the foot of the slide; on a slide
	// that does not show its master's shapes, or of a title master's
	// master that it does not show, declared hidden.
	var masterActs []shownActs
	hideAll := !follows
	hide := hideAll
	for from := m; from != nil; from = from.parent {
		for i := range from.static {
			it := &from.static[i]
			if from != m && m.has[sameAs(it)] && hide == hideAll {
				// A title master often repeats what its master has, in
				// the same place; a reader sees it once, where both are
				// shown or both hidden.
				continue
			}
			if it.fields && it.raw != nil {
				// Its fields say what this slide puts in them. A
				// text that comes to nothing is paid for all the
				// same, so that a master cannot make every slide
				// read it for nothing without end.
				again := item{at: it.at, placed: it.placed, placeholder: -1, textKind: -1, hidden: it.hidden, blip: it.blip, shown: it.shown, alt: it.alt, rec: it.rec, counts: it.ofAlt()}
				s.textAgain(it.raw, &again)
				if it = &again; len(it.paras) == 0 && !s.take(gofastcore.BlockCost) {
					break
				}
			}
			s.static(&part, it, hide)
		}
		masterActs = append(masterActs, shownActs{from.acts, hide})
		hide = hide || !from.follow
	}
	// The speaker's notes: the slide's notes page, then what the notes
	// master puts on every notes page.
	var notesActs []shownActs
	if at, ok := d.notes[notesID]; ok && notesID != 0 && !s.cut {
		if page, ok := d.object(at); ok && page.Type == rtNotes {
			notesActs = s.notes(&part, page, after)
		}
	}
	keptDates := 0
	for _, c := range comments {
		if s.take(gofastcore.BlockCost + len(c.Text)) {
			part.Blocks = append(part.Blocks, c.Block)
			s.cleaned.Add(c.cleaned)
			if c.kept {
				keptDates++
			}
		}
	}
	// What the actions of the slide and its notes page would run, read
	// as text, after what the slide shows, as go-fast-pdf gives a page's
	// scripts on the page.
	for _, b := range s.actions {
		if !s.take(gofastcore.BlockCost + len(b.Text)) {
			break
		}
		part.Blocks = append(part.Blocks, b.Block)
		s.cleaned.Add(b.cleaned)
	}
	// Then those of the master's shapes the slide shows, of its date,
	// footer and number, and of the notes master's: on every slide that
	// shows them, each counted once for the presentation (Deck.programs).
	for _, list := range [][]shownActs{masterActs, footActs, notesActs} {
		for _, a := range list {
			s.giveActs(&part, a)
		}
	}
	// What the handout master puts on every handout: once, with the
	// first slide, as go-fast-ooxml gives it, and what its actions would
	// run.
	if index == 0 && !s.cut {
		for _, a := range s.paperItems(&part, d.handout, [2]bool{}, d.handoutActs) {
			s.giveActs(&part, a)
		}
	}
	if s.cut {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.TextLimitMessage(s.tableCuts.Message("the slide is cut off there")))
	}
	if s.budget {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.DecodeLimitMessage("pictures from there on are named and not read, and charts and equations are not read"))
	}
	// What cleaning counted in names and values is said with the text's.
	s.cleaned.Add(s.lost.TakeCleaned())
	capped := s.lost.Say(&part)
	hasText, hasImage := false, s.sawImage
	for i := range part.Blocks {
		switch {
		case part.Blocks[i].Kind == gofastcore.KindImage:
			hasImage = true
		case unit.OfPicture(&part.Blocks[i]):
			// A picture's alternative text stands for the picture
			// (sawImage), and so does the text drawn in it.
		case part.Blocks[i].Attrs[gofastcore.AttrStored] == "":
			hasText = true // what the slide's actions would run is not shown
		}
	}
	if !hasText {
		if hasImage {
			part.Warn(gofastcore.SeverityWarning, gofastcore.WarnPartImageOnly, "")
		} else {
			part.Warn(gofastcore.SeverityInfo, gofastcore.WarnPartNoText, "")
		}
	}
	if keptDates > 0 {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnInputRepaired, keptDatesMessage(keptDates))
	}
	warn.Cleaned(part.Warn, s.cleaned, "")
	if s.unmapped > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.UnmappedEquation(s.unmapped))
	}
	part.Finish()
	if s.targets > 0 {
		if s.unread == nil {
			s.unread = map[string]int{}
		}
		s.unread[unit.UnreadActions] += s.targets
	}
	return &unit.Result{Part: part, Marks: &d.pics.Marks, Tally: unit.Tally{Limited: s.cut || s.budget || capped, Programs: s.programs, External: s.linked, Damaged: s.damaged, Unread: s.unread, Drawings: s.drawn}}
}

// notes adds the blocks of the slide's notes page, by the definition
// go-fast-ooxml reads a .pptx file's by: speaker notes are text with its
// formatting and links. The text of every shape is a speaker's note, and a
// table is a table, in the order the shapes of a slide are read in (from
// the top down, and from the left across). The page's own header and
// footer follow them. Not given: the picture of the slide, and the date
// and the page's number, which Office works out when it prints. What the
// notes master puts on every notes page follows: its header and footer,
// where the page has none of its own, and its own text. Pictures, charts,
// sounds, videos and other embedded objects are not read; they are
// counted as unread content. The places of a printed page are not those
// of the slide: the blocks have no box, and record the bytes of their
// shape's record in the stream instead (record).
func (s *slideReader) notes(part *gofastcore.Part, page officeart.Rec, after int) []shownActs {
	d := s.d
	was := s.hf
	s.hf = d.notesHF
	defer func() { s.hf = was }()
	s.onNotes = true
	items := s.shapes(drawingOf(page))
	s.onNotes = false
	// The page's own header and footer, in the order of the file, follow
	// its notes.
	var hf []*item
	var own [2]bool // the page has a header [0], a footer [1] of its own
	for i := range items {
		switch items[i].placeholder {
		case phMasterHeader:
			own[0] = true
			hf = append(hf, &items[i])
		case phMasterFooter:
			own[1] = true
			hf = append(hf, &items[i])
		}
	}
	// Room at once for the most blocks the slide is given from here on:
	// the page's own, the notes master's, and those that follow (after,
	// and what the actions of the slide and the page would run).
	n := after + len(s.actions) + d.paperBlocks(d.notesMaster, own, d.notesActs, false)
	for i := range items {
		if it := &items[i]; isNote(it) || it.placeholder == phMasterHeader || it.placeholder == phMasterFooter {
			n += d.blocks(it, false, false)
		}
	}
	s.grow(part, n)
	// The notes: all but the date, the page's number, the picture of the
	// slide, and the header and footer; in the order go-fast-ooxml reads a
	// notes page in, on the page's size.
	for _, k := range s.arrange(items, isNote, d.paperWidth, d.paperHeight, nil) {
		it := &items[k]
		if s.cut {
			return nil
		}
		s.paper(part, it, gofastcore.KindNote, false)
		if kind := d.unreadKind(it); kind != "" {
			if s.unread == nil {
				s.unread = map[string]int{}
			}
			s.unread[kind]++
		}
	}
	for _, it := range hf {
		if s.cut {
			return nil
		}
		kind := gofastcore.KindHeader
		if it.placeholder == phMasterFooter {
			kind = gofastcore.KindFooter
		}
		s.paper(part, it, kind, false)
	}
	// What the notes master puts on the page, and what its actions would
	// run.
	return s.paperItems(part, d.notesMaster, own, d.notesActs)
}

// paperItems adds what the notes master or the handout master puts on a
// page (items): its header and footer, but one the page has of its own
// (own), and its own text, as headers and footers by where it is; a
// header or footer the presentation does not show is declared hidden.
// The handout master shares the notes' record of what is shown
// ([MS-PPT] 2.4.15.6). It returns what the master's actions (acts) would
// run that goes with what it put on the page, each shown or hidden as
// its shape is.
func (s *slideReader) paperItems(part *gofastcore.Part, items []item, own [2]bool, acts []actionBlock) []shownActs {
	d := s.d
	var out []shownActs
	for _, a := range acts {
		hidden := false
		switch a.placeholder {
		case phMasterHeader:
			if own[0] {
				continue
			}
			hidden = d.notesHFSaid && d.notesHF.flags&hfHeader == 0
		case phMasterFooter:
			if own[1] {
				continue
			}
			hidden = d.notesHFSaid && d.notesHF.flags&hfFooter == 0
		}
		out = append(out, shownActs{[]actionBlock{a}, hidden})
	}
	for i := range items {
		if s.cut {
			return out
		}
		it := &items[i]
		kind, hidden := gofastcore.KindFooter, false
		switch {
		case it.placeholder == phMasterHeader:
			if own[0] {
				continue
			}
			// Shown where the presentation says; declared hidden where not.
			kind, hidden = gofastcore.KindHeader, d.notesHFSaid && d.notesHF.flags&hfHeader == 0
		case it.placeholder == phMasterFooter:
			if own[1] {
				continue
			}
			hidden = d.notesHFSaid && d.notesHF.flags&hfFooter == 0
		case it.placed && d.paperHeight > 0 && (it.at.y0+it.at.y1)/2 < d.paperHeight/2:
			kind = gofastcore.KindHeader // text of its own, at the top of the page
		}
		if it.fields && it.raw != nil && it.rows == nil {
			// Its fields say what this page puts in them: the slide's
			// number is the page's. A text that comes to nothing is paid
			// for all the same, as a master's is.
			again := item{placeholder: it.placeholder, textKind: -1, hidden: it.hidden, placed: it.placed, at: it.at, rec: it.rec}
			s.textAgain(it.raw, &again)
			if len(again.paras) == 0 && !s.take(gofastcore.BlockCost) {
				return out
			}
			it = &again
		}
		s.paper(part, it, kind, hidden)
	}
	return out
}

// paper adds the text or the table of a shape of a notes page or of the
// notes master, as blocks of the given kind: a speaker's note, a header
// or a footer.
func (s *slideReader) paper(part *gofastcore.Part, it *item, kind gofastcore.Kind, hidden bool) {
	hidden = hidden || it.hidden
	place := func(b *gofastcore.Block) {
		s.record(b, it)
		if hidden {
			b.Display = gofastcore.DisplayHidden
		}
	}
	if it.rows != nil {
		s.table(part, it, place)
		return
	}
	for i, p := range it.paras {
		if !s.take(gofastcore.BlockCost + len(p.text) + unit.HrefBytes(p.spans)) {
			return
		}
		s.count(it, i)
		b := gofastcore.Block{Kind: kind, Text: p.text, Spans: p.spans}
		if kind == gofastcore.KindNote {
			b.Attrs = map[string]string{gofastcore.AttrNoteType: gofastcore.NoteSpeaker}
		}
		place(&b)
		part.Blocks = append(part.Blocks, b)
	}
}

// masterOf returns what the slide's master says of a level of a kind of
// text: of the kind the text's header names, or of the placeholder's.
func (s *slideReader) masterOf(kind, placeholder, level int) (paraStyle, bool) {
	if kind < 0 {
		switch placeholder {
		case phBody, phVertBody:
			kind = textBody
		default:
			kind = textOther
		}
	}
	styles := s.styles[kind]
	if styles == nil {
		switch kind {
		case textCenterBody, textHalfBody, textQuarterBody:
			styles = s.styles[textBody]
		case textCenterTitle:
			styles = s.styles[textTitle]
		}
	}
	if len(styles) == 0 {
		return paraStyle{}, false
	}
	return styles[min(max(level, 0), len(styles)-1)], true
}

// take takes what a block costs from what the document may hold.
func (s *slideReader) take(n int) bool {
	if s.cut || !s.room.Take(n) {
		s.cut = true
		return false
	}
	return true
}

// emit adds the blocks of one shape to the slide's part.
func (s *slideReader) emit(part *gofastcore.Part, it *item, title bool) {
	place := func(b *gofastcore.Block) {
		if it.placed {
			b.Loc.BBox = box(it.at)
		}
		s.record(b, it)
		if it.hidden {
			b.Display = gofastcore.DisplayHidden
		}
	}
	if it.rows != nil {
		s.table(part, it, place)
		return
	}
	// What the shape's text is: a title, a subtitle, the date, the footer
	// or the number of the slide, or the body.
	kind, level := gofastcore.KindParagraph, uint8(0)
	body := false
	switch {
	case title:
		kind, level = gofastcore.KindHeading, 1
	case it.placeholder == phSubTitle:
		kind, level = gofastcore.KindHeading, 2
	case it.placeholder == phMasterDate || it.placeholder == phMasterNumber || it.placeholder == phMasterFooter:
		kind = gofastcore.KindFooter
	case it.placeholder == phMasterHeader:
		kind = gofastcore.KindHeader
	case it.placeholder == phBody || it.placeholder == phVertBody ||
		it.placeholder < 0 && (it.textKind == textBody || it.textKind == textCenterBody || it.textKind == textHalfBody || it.textKind == textQuarterBody):
		body = true
	}
	var count, scheme [9]int // the numbers of the numbered paragraphs, by level
	// A title of several paragraphs is one heading, on several lines:
	// its paragraphs are joined (blocktext.Lines) once all are read.
	titleAt := -1
	joinTitle := func() {
		if titleAt >= 0 {
			b := &part.Blocks[titleAt]
			b.Text, b.Spans, _ = s.joined.Finish()
		}
	}
	for i, p := range it.paras {
		if !s.take(gofastcore.BlockCost + len(p.text) + unit.HrefBytes(p.spans)) {
			joinTitle()
			return
		}
		s.count(it, i)
		b := gofastcore.Block{Kind: kind, Level: level, Text: p.text, Spans: p.spans}
		if kind == gofastcore.KindHeading && i > 0 {
			if titleAt < 0 {
				titleAt = len(part.Blocks) - 1
				s.joined.Add("", part.Blocks[titleAt].Text, part.Blocks[titleAt].Spans, 0)
			}
			s.joined.Add("", p.text, p.spans, 0)
			continue
		}
		if kind == gofastcore.KindParagraph {
			// What the paragraph does not say of its bullet, the master
			// says for its kind of text and its level; the body's
			// paragraphs have bullets where neither says.
			bullet, mark, font := p.bullet, p.mark, p.font
			if m, ok := s.masterOf(it.textKind, it.placeholder, p.level); ok {
				if bullet == 0 {
					bullet = m.bullet
				}
				if mark == "" {
					mark = m.mark
				}
				if font < 0 {
					font = m.font
				}
			}
			level := min(max(p.level, 0), 8)
			for l := level + 1; l < len(count); l++ {
				count[l] = 0
			}
			if a := p.auto(it); a.on && bullet >= 0 {
				// A numbered paragraph: the next number of its level.
				if count[level] == 0 || scheme[level] != a.scheme {
					count[level], scheme[level] = a.start, a.scheme
				} else {
					count[level]++
				}
				b.Kind, b.Level, b.Ordered = gofastcore.KindListItem, uint8(level)+1, true
				b.Marker = number(a.scheme, count[level])
			} else if count[level] = 0; bullet > 0 || body && bullet == 0 {
				b.Kind, b.Level = gofastcore.KindListItem, uint8(min(p.level, 8))+1
				if mark == "" {
					mark = "•"
				}
				name := ""
				if font >= 0 && font < len(s.d.fonts) {
					name = s.d.fonts[font]
				}
				b.Marker = label.Bullet(mark, name)
			}
		}
		place(&b)
		if title && part.Name == "" {
			part.Name = strings.ReplaceAll(p.text, "\n", " ")
		}
		part.Blocks = append(part.Blocks, b)
	}
	joinTitle()
	if title && len(part.Blocks) > 0 && part.Name != "" {
		// The part's name is the whole title.
		for i := range part.Blocks {
			if part.Blocks[i].Kind == gofastcore.KindHeading && part.Blocks[i].Level == 1 {
				part.Name = clean.Label(strings.Join(strings.Fields(part.Blocks[i].Text), " "))
				break
			}
		}
	}
	if s.d.graphs[it.object] && s.chart(part, it, place) {
		return // the picture of a chart that is read is the chart drawn
	}
	if s.d.equations[it.object] && s.equation(part, it, place) {
		return // and that of an equation the equation drawn
	}
	if it.blip > 0 {
		s.picture(part, it, place)
	}
}

// table adds a table made of the shapes of a group.
func (s *slideReader) table(part *gofastcore.Part, it *item, place func(*gofastcore.Block)) {
	if s.cut {
		return
	}
	// The table is a block, and each of its cells takes room, filled or
	// not: the room is taken row by row (a table read whole has taken
	// BlockCost, RowCost for each row and CellCost for each cell of its
	// grid), with the text
	// of the row's cells. Where the slide has no room for a row, that
	// row is left out, whole, the table is given with the rows before
	// it, and the reading of the slide ends there.
	rows, cells := it.rows, it.cells
	fit := warn.RowFit{Budget: s.room}
	for i, row := range rows {
		size := 0
		for _, c := range row {
			size += len(c)
		}
		if !fit.Add(len(row), len(row)) || !s.room.Take(size) {
			s.cut = true
			if i == 0 {
				return
			}
			rows, cells = rows[:i], nil
			for _, c := range it.cells {
				if c.Row < i {
					cells = append(cells, c)
				}
			}
			s.tableCuts.Cut(i)
			break
		}
	}
	for _, c := range it.counts {
		if c.at >= 0 && c.at < len(rows) {
			s.cleaned.Add(c.n)
		}
	}
	b := gofastcore.Block{Kind: gofastcore.KindTable, Table: &gofastcore.Table{Rows: rows, Display: cells}}
	if cells != nil {
		b.Display = gofastcore.DisplayHidden
	}
	if name := clean.Name(it.name); name != "" {
		// The table takes the name of its group (wzName, "Table 3"),
		// as go-fast-ooxml gives a table its frame's name and
		// go-fast-odf its frame's. Held to the length of a name, it
		// is not charged to the text budget.
		b.Attrs = map[string]string{gofastcore.AttrName: name}
		s.lost.NameOver(warn.Over(it.name))
	}
	place(&b)
	part.Blocks = append(part.Blocks, b)
}

// object returns the compound file of the embedded object a shape
// shows. The file is charged to what the document may decode each time
// it is read, compressed or not: a presentation can show one object in
// as many shapes as it likes.
func (s *slideReader) object(it *item, what string) ([]byte, bool) {
	decoded := gofastcore.DecodeBudgetFrom(s.ctx)
	left := int64(1) << 40
	if decoded != nil {
		left = decoded.Left()
	}
	data, _, ok, over := s.d.storage(it.object, left)
	if over || ok && !decoded.Take(int64(len(data))) {
		s.budget = true
		return nil, false
	}
	if !ok {
		// Not over the limit, and not read: damaged.
		s.damaged = append(s.damaged, what)
		return nil, false
	}
	return data, true
}

// equation adds the equation a shape shows, in its linear form. It
// reports whether the equation was read; one that was not is a picture
// on the slide and a file among the embedded ones, as any other object.
func (s *slideReader) equation(part *gofastcore.Part, it *item, place func(*gofastcore.Block)) bool {
	if s.cut {
		return true
	}
	data, ok := s.object(it, "an equation")
	if !ok {
		return false
	}
	text, unmapped, ok := s.d.cfg.Equation(data)
	if !ok {
		return false
	}
	text, n := clean.StringCounts([]byte(text), clean.Prose)
	if text != "" && !s.take(gofastcore.BlockCost+len(text)) {
		return true
	}
	s.cleaned.Add(n)
	if text == "" {
		return true // an equation with nothing in it
	}
	s.unmapped += unmapped
	b := gofastcore.Block{Kind: gofastcore.KindFormula, Text: text, Attrs: map[string]string{gofastcore.AttrNotation: gofastcore.NotationUnicodeMath}}
	place(&b)
	part.Blocks = append(part.Blocks, b)
	return true
}

// chart adds the blocks of the Microsoft Graph chart a shape shows. It
// reports whether the chart was read.
func (s *slideReader) chart(part *gofastcore.Part, it *item, place func(*gofastcore.Block)) bool {
	if s.cut {
		return true
	}
	data, ok := s.object(it, "a chart")
	if !ok {
		return false
	}
	blocks, cut, ok := s.d.cfg.Chart(s.ctx, data)
	if !ok {
		s.damaged = append(s.damaged, "a chart")
		return false
	}
	for i := range blocks {
		place(&blocks[i])
	}
	part.Blocks = append(part.Blocks, blocks...)
	s.cut = s.cut || cut
	return true
}

// What a HeadersFootersAtom says is shown.
const (
	hfHeader = 0x10
	hfFooter = 0x20
)

// headFoot is what a slide or a notes page is said to show at its head
// and its foot (HeadersFootersAtom, [MS-PPT] 2.4.15.2).
type headFoot struct {
	flags                uint16
	date, header, footer string
}

// readHeadFoot reads a HeadersFooters container. Its texts are as the
// file has them, but for the white space at their ends: they are cleaned,
// and what that counts is counted, with the text whose field each fills
// (text).
func readHeadFoot(r officeart.Rec) headFoot {
	var hf headFoot
	officeart.Walk(r.Body, func(c officeart.Rec, _ int) bool {
		switch c.Type {
		case rtHeadersFootersAtom:
			if len(c.Body) >= 4 {
				hf.flags = le.Uint16(c.Body[2:])
			}
		case rtCString:
			v := clean.TrimSpace(wide(c.Body))
			switch c.Inst {
			case 0:
				hf.date = v
			case 1:
				hf.header = v
			case 2:
				hf.footer = v
			}
		}
		return true
	})
	return hf
}

// static adds the text of a master's own to a slide that follows it, at
// the head of the slide or at its foot, and the picture it shows.
func (s *slideReader) static(part *gofastcore.Part, it *item, hide bool) {
	kind := gofastcore.KindFooter
	if it.placed && s.d.height > 0 && (it.at.y0+it.at.y1)/2 < s.d.height/2 {
		kind = gofastcore.KindHeader
	}
	place := func(b *gofastcore.Block) {
		if it.placed {
			b.Loc.BBox = box(it.at)
		}
		s.record(b, it)
		if it.hidden {
			b.Display = gofastcore.DisplayHidden
		}
		if hide {
			// The copy's own spans and regions are marked: the master's,
			// which every slide shares, are left as they are.
			if len(b.Spans) > 0 {
				b.Spans = slices.Clone(b.Spans)
			}
			if t := b.Table; t != nil && len(t.Display) > 0 {
				tc := *t
				tc.Display = slices.Clone(t.Display)
				b.Table = &tc
			}
			b.SetDisplayWhole(gofastcore.DisplayHidden)
		}
	}
	if it.rows != nil {
		s.table(part, it, place)
		return
	}
	for i, p := range it.paras {
		if !s.take(gofastcore.BlockCost + len(p.text) + unit.HrefBytes(p.spans)) {
			return
		}
		s.count(it, i)
		b := gofastcore.Block{Kind: kind, Text: p.text, Spans: p.spans}
		place(&b)
		part.Blocks = append(part.Blocks, b)
	}
	if it.blip > 0 {
		s.picture(part, it, place)
	}
}

// blocks is the most blocks a shape gives a page: one for each paragraph
// of its text, or one for its table, and on a slide (slide, emit and
// static) one for the picture, the chart or the equation it shows; a
// chart of several blocks adds the rest when it is read. Of a master's
// text with fields, which each page fills in (again), every paragraph
// with characters or a field is counted (item.lines): a field empty
// where the master was read may not be on the page.
func (d *Deck) blocks(it *item, slide, again bool) int {
	if it.rows != nil {
		return 1
	}
	n := len(it.paras)
	if again {
		n = max(n, it.lines)
	}
	if slide && (it.blip > 0 && (d.opts == nil || d.opts.Images != gofastcore.ImagesNone || it.alt != "") || d.graphs[it.object] || d.equations[it.object]) {
		n++
	}
	return n
}

// countBlocks sets what a master gives a slide at most (master.blocks,
// master.actBlocks), as Deck.slide gives it: its own text, pictures and
// tables and those of the masters it follows, but for what the slide's
// master repeats of them, and what their actions would run.
func (d *Deck) countBlocks(m *master) {
	m.blocks, m.actBlocks = [2]int{}, 0
	// Whether what is given is hidden, on a slide that does not show its
	// master's shapes [0] and on one that does [1].
	hide := [2]bool{true, false}
	for from := m; from != nil; from = from.parent {
		for i := range from.static {
			it := &from.static[i]
			n := d.blocks(it, true, it.fields && it.raw != nil)
			repeat := from != m && m.has[sameAs(it)]
			for k := range hide {
				if !repeat || hide[k] != (k == 0) {
					m.blocks[k] += n
				}
			}
		}
		m.actBlocks += len(from.acts)
		for k := range hide {
			hide[k] = hide[k] || !from.follow
		}
	}
}

// grow makes room in the part's blocks for n more, in one array of the
// size asked for, where append would take several, each up to twice the
// last: no more than what the document may still hold can pay for (a
// block costs BlockCost at the least), and one.
func (s *slideReader) grow(part *gofastcore.Part, n int) {
	n = int(min(int64(n), max(s.room.Left(), 0)/gofastcore.BlockCost+1))
	if cap(part.Blocks)-len(part.Blocks) < n {
		blocks := make([]gofastcore.Block, len(part.Blocks), len(part.Blocks)+n)
		copy(blocks, part.Blocks)
		part.Blocks = blocks
	}
}

// paperBlocks is the most blocks the notes master or the handout master
// gives a page, as paperItems gives them: those of its shapes (items) and
// what their actions (acts) would run, but for the header and the footer
// where the page has its own (own). again says the page fills in the
// fields of their texts with other words than the master was read with.
// A notes page fills them in with the same (Deck.notesHF), but for the
// slide's number, which is never empty, as the 0 the notes master was
// read with is not; the first slide fills in the handout master's with
// its own.
func (d *Deck) paperBlocks(items []item, own [2]bool, acts []actionBlock, again bool) int {
	mine := func(placeholder int) bool {
		return placeholder == phMasterHeader && own[0] || placeholder == phMasterFooter && own[1]
	}
	n := 0
	for i := range acts {
		if !mine(acts[i].placeholder) {
			n++
		}
	}
	for i := range items {
		if it := &items[i]; !mine(it.placeholder) {
			n += d.blocks(it, false, again && it.fields && it.raw != nil && it.rows == nil)
		}
	}
	return n
}

// storedMasters gives in the stored part what each master no slide
// follows holds (Deck.unused): its text, pictures and tables as a slide
// that followed it would be given them, with their places, each block
// stored as `master` with the master's name, then what the actions of
// its shapes would run, as macros. Its placeholders, those of the date,
// the footer and the slide's number among them, are filled only by a
// slide: they are not given, and their actions are given as a master's
// placeholders' are. The fields of its text keep the characters the
// file writes for them, as no slide fills them. It returns what of them
// is not read, by kind, and the control characters taken out.
func (d *Deck) storedMasters(ctx context.Context, part *stored.Part) (unread map[string]int, drawn *metafile.Remarks, cleaned clean.Counts) {
	unmapped := 0
	for _, m := range d.unused {
		if part.Full() {
			break
		}
		s := &slideReader{d: d, ctx: ctx, room: part.Room(), ref: &d.masterRefs[m.ref], styles: m.styles, inMaster: true, asWritten: true, drawn: drawn}
		first := len(part.Blocks)
		for i := range m.static {
			it := &m.static[i]
			if it.fields && it.raw != nil {
				again := item{at: it.at, placed: it.placed, placeholder: -1, textKind: -1, hidden: it.hidden, blip: it.blip, shown: it.shown, alt: it.alt, rec: it.rec, counts: it.ofAlt()}
				s.textAgain(it.raw, &again)
				it = &again
			}
			s.static(&part.Part, it, false)
			if s.cut {
				break
			}
		}
		for i := first; i < len(part.Blocks); i++ {
			b := &part.Blocks[i]
			attrs := map[string]string{gofastcore.AttrStored: gofastcore.StoredMaster}
			if m.name != "" {
				attrs[gofastcore.AttrName] = m.name
			}
			for k, v := range b.Attrs {
				attrs[k] = v
			}
			b.Attrs = attrs
		}
		acts := slices.Clone(m.acts)
		for _, ph := range []int{phMasterDate, phMasterFooter, phMasterNumber} {
			acts = append(acts, m.footActs[ph]...)
		}
		for _, a := range acts {
			if s.cut || !part.Add(a.Block) {
				break
			}
			cleaned.Add(a.cleaned)
		}
		switch {
		case s.cut:
			part.Cut()
		case s.budget:
			part.Spent()
		}
		if s.sawImage {
			part.SawImage()
		}
		if first < len(part.Blocks) {
			cleaned.Add(m.nameCounts) // its blocks name it
		}
		part.Lost.Merge(&s.lost)
		part.Damaged = append(part.Damaged, s.damaged...)
		cleaned.Add(s.cleaned)
		unmapped += s.unmapped
		drawn = s.drawn
		for k, v := range s.unread {
			if unread == nil {
				unread = map[string]int{}
			}
			unread[k] += v
		}
	}
	if unmapped > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.UnmappedEquation(unmapped))
	}
	return unread, drawn, cleaned
}

// recPlace is where a record is in the stream: its first byte and its
// length, header included; a length of 0 for none.
type recPlace struct{ at, n int64 }

// record gives a block from a shape of a master, the notes master or the
// handout master the place of the shape's record in the stream, as well
// as its box on the slide; a block from a shape of a notes page, which
// has no box, that place alone.
func (s *slideReader) record(b *gofastcore.Block, it *item) {
	if it.rec.n > 0 {
		b.Loc.Path, b.Loc.Offset, b.Loc.Length = s.d.cfg.Stream, it.rec.at, it.rec.n
	}
}

// shownActs is what actions of a master would run, given on a slide
// with the shape they are of: shown, or hidden where the slide does not
// show it.
type shownActs struct {
	acts   []actionBlock
	hidden bool
}

// giveActs adds to the slide what the actions of a master's shape would
// run (a), each block a copy of the master's, as the slide's own are
// given.
func (s *slideReader) giveActs(part *gofastcore.Part, a shownActs) {
	for _, b := range a.acts {
		if !s.take(gofastcore.BlockCost + len(b.Text)) {
			return
		}
		if a.hidden {
			b.Display = gofastcore.DisplayHidden
		}
		part.Blocks = append(part.Blocks, b.Block)
		s.cleaned.Add(b.cleaned)
	}
}

// same is what makes two things of a master the same to a reader: the
// place, the picture and its position, the kind of placeholder and the
// text.
type same struct {
	at          rect
	blip        uint32
	shown       officeart.Shown
	placeholder int
	text        string
}

// sameAs gives what an item is compared by.
func sameAs(it *item) same {
	var sb strings.Builder
	for i := range it.paras {
		sb.WriteString(it.paras[i].text)
		sb.WriteByte('\r')
	}
	for _, row := range it.rows {
		for _, c := range row {
			sb.WriteString(c)
			sb.WriteByte('\t')
		}
		sb.WriteByte('\r')
	}
	return same{it.at, it.blip, it.shown, it.placeholder, sb.String()}
}

// auto returns the automatic numbering of a paragraph of a shape.
func (p *para) auto(it *item) auto {
	// A paragraph whose characters name no entry has the first.
	if ext := max(p.ext, 0); ext < len(it.autos) {
		return it.autos[ext]
	}
	return auto{}
}

// number writes a number the way a scheme of automatic numbering says
// ([MS-PPT] 2.13.36).
func number(scheme, n int) string {
	if n < 1 {
		n = 1
	}
	v := strconv.Itoa(n)
	switch scheme {
	case 0, 8, 9:
		v = strings.ToLower(label.Letters(n))
	case 1, 10, 11:
		v = label.Letters(n)
	case 4, 5, 6:
		v = strings.ToLower(label.Roman(n))
	case 7, 14, 15:
		v = label.Roman(n)
	}
	switch scheme {
	case 2, 5, 9, 11, 15:
		return v + ")"
	case 4, 8, 10, 12, 14:
		return "(" + v + ")"
	case 13:
		return v
	}
	return v + "."
}

func round(v float64) float64 { return math.Round(v*100) / 100 }

// box gives the place of a shape as a rectangle of the part: a shape
// that is flipped says its edges the other way round.
func box(at rect) gofastcore.Rect {
	return gofastcore.Rect{X0: round(min(at.x0, at.x1)), Y0: round(min(at.y0, at.y1)), X1: round(max(at.x0, at.x1)), Y1: round(max(at.y0, at.y1))}
}

// picture adds the picture a shape shows, or, where pictures are not
// asked for, the note of its alternative text, if it has one; and the note
// of the text it draws, if it is a drawing of Windows.
func (s *slideReader) picture(part *gofastcore.Part, it *item, place func(*gofastcore.Block)) {
	mode := gofastcore.ImagesMeta
	if s.d.opts != nil {
		mode = s.d.opts.Images
	}
	if mode == gofastcore.ImagesNone {
		// No image block: the picture's alternative text, text its
		// author wrote, is kept as a note where the picture stands,
		// named as the format names it (wzDescription).
		s.sawImage = true
		if it.alt != "" {
			if !s.take(unit.AltCost(it.alt)) {
				return
			}
			s.count(it, inAlt)
			b := unit.AltNote(it.alt)
			place(&b)
			part.Blocks = append(part.Blocks, b)
		}
	}
	var blip officeart.Rec
	var body func() []byte // reads its body, where it has none
	at := ""               // its place in the Pictures stream, if it is there
	if int64(it.blip) <= int64(len(s.d.store)) {
		e := s.d.store[it.blip-1]
		blip = e.Blip
		// A picture the store does not hold is in the Pictures stream, at
		// the place its entry gives.
		if blip.Type == 0 {
			at = strconv.FormatUint(uint64(e.Offset), 10)
		}
		if blip.Type == 0 && int64(e.Offset)+8 <= int64(len(s.d.cfg.Pictures)) {
			if rec, _, ok := officeart.Next(s.d.cfg.Pictures[e.Offset:]); ok {
				blip = rec
			}
		} else if blip.Type == 0 {
			blip, body = s.d.drawing(e.Offset)
		}
	}
	href := ""
	switch {
	case mode != gofastcore.ImagesNone:
		if unit.ImageHref(s.d.opts) {
			// A picture that is a link is given where it leads.
			href = it.href
		}
		if !s.take(gofastcore.BlockCost + len(it.alt) + len(href)) {
			return
		}
		s.count(it, inAlt)
	case s.cut || !officeart.IsDrawing(blip):
		return
	}
	pic, err := s.d.pics.Read(s.ctx, "image"+strconv.Itoa(int(it.blip)), at, blip, body, mode)
	if err != nil {
		s.budget = true
	}
	b := gofastcore.Block{Kind: gofastcore.KindImage}
	if mode != gofastcore.ImagesNone {
		img := pic.Image
		img.Href = href
		b.Text, b.Image = it.alt, &img
	}
	place(&b)
	text, drawn := s.d.pics.Place(pic, &b, it.shown.Cut(), it.shown.Turn, &s.drawn)
	over := false
	if mode != gofastcore.ImagesNone {
		if it.object != 0 {
			// The picture of an embedded object names the object's document.
			n := 0
			if n, over = s.d.childOf(s.ctx, it.object); n > 0 {
				b.Attrs = map[string]string{gofastcore.AttrChild: strconv.Itoa(n)}
			}
			s.budget = s.budget || over
		}
		part.Blocks = append(part.Blocks, b)
	}
	if drawn && it.object != 0 && !pic.Info.Icon {
		// A file that is read has the text, but for the label of an icon.
		reads := false
		reads, over = s.d.reads(s.ctx, it.object)
		drawn, s.budget = !reads, s.budget || over
	}
	if drawn {
		part.Blocks = append(part.Blocks, text)
	}
}

// commentBlock is the note of a comment. cleaned is what cleaning counted
// in its text and its author's name; kept says that its date is not a
// date that can be read, and is kept as written (commentDate).
type commentBlock struct {
	gofastcore.Block
	cleaned clean.Counts
	kept    bool
}

// comment reads a comment on a slide: its author, its text and when it
// was written ([MS-PPT] 2.5.23).
func (s *slideReader) comment(r officeart.Rec) (b commentBlock, ok bool) {
	var author, text, date string
	officeart.Walk(r.Body, func(c officeart.Rec, _ int) bool {
		switch c.Type {
		case rtCString:
			v := wide(c.Body)
			switch c.Inst {
			case 0:
				author = v
			case 1:
				text = v
			}
		case rtComment10Atom:
			// A number, then the time.
			if len(c.Body) >= 20 {
				date, b.kept = commentDate(c.Body[4:20])
			}
		}
		return true
	})
	text, n := clean.StringCounts([]byte(text), clean.Prose)
	if text == "" {
		s.cleaned.Add(n) // nothing is left of it: no block gives it
		return commentBlock{}, false
	}
	b.cleaned = n
	b.Block = gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteComment}}
	if a, n := clean.StringCounts([]byte(author), clean.Prose); a != "" {
		b.Attrs[gofastcore.AttrAuthor] = s.lost.Name(a)
		b.cleaned.Add(n)
	}
	if date != "" {
		b.Attrs[gofastcore.AttrDate] = date
	}
	return b, true
}

// commentDate reads the date of a comment for its note's Attrs["date"]:
// the eight numbers of 16 bits of its Comment10Atom: year, month,
// day of the week, day, hour, minute, second and thousandths. It is
// given in ISO 8601 with no zone. All zero is no date, as a Word
// document's packed date of zero. One that is not a date (a year before
// 1601 or past 9999, a month 0 or 13, a day its month does not have, an
// hour past 23, a minute or a second past 59) is not made into another
// date and not dropped: it is kept as written, the eight numbers in
// decimal in the order of the file with a space between them, and kept
// says so: it is counted where the note is given
// (slideReader.keptDates).
func commentDate(t []byte) (date string, kept bool) {
	y, mo, da := int(le.Uint16(t)), int(le.Uint16(t[2:])), int(le.Uint16(t[6:]))
	h, mi, se := int(le.Uint16(t[8:])), int(le.Uint16(t[10:])), int(le.Uint16(t[12:]))
	if y >= 1601 && y < 10000 && unit.ValidDate(y, mo, da) && h < 24 && mi < 60 && se < 60 {
		return pad(y, 4) + "-" + pad(mo, 2) + "-" + pad(da, 2) + "T" + pad(h, 2) + ":" + pad(mi, 2) + ":" + pad(se, 2), false
	}
	var written []byte
	zero := true
	for i := 0; i < 16; i += 2 {
		v := le.Uint16(t[i:])
		zero = zero && v == 0
		if i > 0 {
			written = append(written, ' ')
		}
		written = strconv.AppendUint(written, uint64(v), 10)
	}
	if zero {
		return "", false
	}
	return string(written), true
}

// keptDatesMessage says that the dates of n notes of comments are kept
// as written, in the words a Word document's are said in.
func keptDatesMessage(n int) string {
	if n == 1 {
		return `1 date of a comment is not a date that can be read; it is kept as written in the note's Attrs["date"]`
	}
	return strconv.Itoa(n) + ` dates of comments are not dates that can be read; they are kept as written in the notes' Attrs["date"]`
}

func pad(v, width int) string {
	s := strconv.Itoa(v)
	for len(s) < width {
		s = "0" + s
	}
	return s
}

// wide reads UTF-16 text.
func wide(b []byte) string {
	var out []byte
	var high rune
	for i := 0; i+1 < len(b); i += 2 {
		r := rune(le.Uint16(b[i:]))
		switch {
		case r >= 0xD800 && r < 0xDC00:
			high = r
			continue
		case r >= 0xDC00 && r < 0xE000:
			if high != 0 {
				out = utf8.AppendRune(out, 0x10000+(high-0xD800)<<10+(r-0xDC00))
			}
		default:
			out = utf8.AppendRune(out, r)
		}
		high = 0
	}
	return string(out)
}

// macros reads the modules of the presentation's VBA project, which is a
// compound file kept in an object of its own, into the stored part.
func (d *Deck) macros(ctx context.Context, part *stored.Part) {
	decoded := gofastcore.DecodeBudgetFrom(ctx)
	left := int64(1) << 40
	if decoded != nil {
		left = decoded.Left()
	}
	data, compressed, ok, over := d.storage(d.vba, left)
	if over {
		// It expands to more than the limit on what is decoded allows.
		part.Spent()
		return
	}
	if !ok {
		part.Damaged = append(part.Damaged, "the VBA project")
		return
	}
	if compressed && !decoded.Take(int64(len(data))) {
		part.Spent()
		return
	}
	f, err := cfb.Open(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		part.Damaged = append(part.Damaged, "the VBA project")
		return
	}
	stored.Macros(ctx, f, stored.Projects(f), part)
}
