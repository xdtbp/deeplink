package xls

import (
	"bytes"
	"context"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/ptg"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// What a workbook holds that is shown on no sheet: its defined names (a
// name can stand for a text that appears nowhere else), the formulas of
// its Excel 4 macro sheets and the code of its VBA project, which are
// programs. They are read as data, never evaluated, and given in the
// document's stored part (gofastcore.PartStored), with no display
// reason.

// unreadFormula is the kind under which formulas not read back are
// counted.
const unreadFormula = unit.UnreadFormulas

// definedName is one name the workbook defines.
type definedName struct {
	name    string // with its sheet in front, for a name local to a sheet
	formula string
	cleaned counted // what cleaning counted in its name and its formula
	at, n   int     // its record in the workbook's stream: where it starts, and its length
}

// The names Excel gives its own defined names, which the file holds as a
// number ([MS-XLS] 2.5.66); an .xlsx file writes them with this prefix.
var builtinNames = [...]string{"Consolidate_Area", "Auto_Open", "Auto_Close", "Extract", "Database", "Criteria", "Print_Area",
	"Print_Titles", "Recorder", "Data_Form", "Auto_Activate", "Auto_Deactivate", "Sheet_Title", "_FilterDatabase"}

// rawName is a defined name as its record gives it, before the formulas
// can be read back: they refer to one another.
type rawName struct {
	name        string
	cleaned     clean.Counts // what cleaning its name counted
	sheet       int          // the sheet it is local to, from 1; 0 for the workbook's
	rgce, extra []byte
	at, n       int // its record in the workbook's stream
}

// linkReader gathers what the formulas of a workbook refer to outside
// themselves while its globals are read.
type linkReader struct {
	sheets []string // of every BoundSheet record, in order
	links  []ptg.Link
	xti    []ptg.XTI
	names  []rawName
	books  int // links to other workbooks so far
	raw    []byte
}

// supBook reads a SupBook record: this workbook, the add-ins, or another
// file and its sheets ([MS-XLS] 2.4.271).
func (l *linkReader) supBook(b *Book, c *cursor) {
	if len(c.b) < 4 || b.biff5 {
		return
	}
	if len(l.links) >= warn.MaxExternalLinks {
		b.docLost.Add(warn.CapExternalLinks, 1)
		l.links = append(l.links[:warn.MaxExternalLinks], ptg.Link{})[:warn.MaxExternalLinks]
		return
	}
	tabs, cch := int(le.Uint16(c.b)), le.Uint16(c.b[2:])
	switch cch {
	case 0x0401:
		l.links = append(l.links, ptg.Link{Kind: ptg.LinkSelf})
		return
	case 0x3A01:
		l.links = append(l.links, ptg.Link{Kind: ptg.LinkAddin})
		return
	}
	// Another file: its path, then the names of its sheets. The path of a
	// workbook is encoded, and begins with the mark of that; what does
	// not, and has the mark between an application and a topic, is a DDE
	// or OLE link, and what formulas take through it is not read back. A
	// path of one space is a link that is not used ([MS-XLS] 2.5.277).
	c.b = c.b[2:]
	path, ok := c.str(reuse(l.raw))
	l.raw = path
	link := ptg.Link{Kind: ptg.LinkBook}
	switch {
	case string(path) == " ":
		l.links = append(l.links, ptg.Link{})
		return
	case len(path) > 0 && path[0] != 0x01 && bytes.IndexByte(path, 0x03) >= 0:
		link.Kind = ptg.LinkOther
	}
	b.external++
	if link.Kind == ptg.LinkBook {
		l.books++
		link.Book = l.books
		for i := 0; ok && i < tabs; i++ {
			if len(c.b) == 0 && !c.cont() {
				break
			}
			var name []byte
			name, ok = c.str(reuse(l.raw))
			l.raw = name
			if len(link.Sheets) >= warn.MaxExternalNames {
				b.docLost.Add(warn.CapExternalSheets, 1)
				continue
			}
			shown, n := clean.StringCounts(name, clean.Prose)
			link.Sheets = append(link.Sheets, clean.Label(shown))
			if m := b.mark(n); m != 0 {
				link.SheetMarks = append(link.SheetMarks, make([]int32, len(link.Sheets)-len(link.SheetMarks))...)
				link.SheetMarks[len(link.Sheets)-1] = m
			}
		}
	}
	if n := len(link.Sheets) - len(link.SheetMarks); link.SheetMarks != nil && n > 0 {
		link.SheetMarks = append(link.SheetMarks, make([]int32, n)...)
	}
	l.links = append(l.links, link)
}

// externName reads an ExternName record: a name the formulas take through
// the link before it ([MS-XLS] 2.4.105).
func (l *linkReader) externName(b *Book, c *cursor) {
	if len(l.links) == 0 || len(c.b) < 7 {
		return
	}
	link := &l.links[len(l.links)-1]
	if len(link.Names) >= warn.MaxExternalNames {
		b.docLost.Add(warn.CapExternalNames, 1)
		return
	}
	flags := le.Uint16(c.b)
	const ole = 0x0002 | 0x0004 | 0x0008 | 0x0010 // a DDE or OLE link's item
	n := ptg.ExternName{}
	if flags&ole == 0 && link.Kind != ptg.LinkOther {
		n.Sheet = int32(le.Uint16(c.b[2:]))
		c.b = c.b[6:]
		if name, ok := c.shortStr(reuse(l.raw)); ok {
			shown, counts := clean.StringCounts(name, clean.Prose)
			n.Name, n.Mark = clean.Label(shown), b.mark(counts)
			l.raw = name
		}
		if link.Kind == ptg.LinkAddin {
			n.Sheet = 0
		}
	}
	// A name that is not read still takes its number.
	link.Names = append(link.Names, n)
}

// externSheet reads the ExternSheet record: the table that the 3-D
// references of formulas index, each entry a link and a range of its
// sheets ([MS-XLS] 2.4.104).
func (l *linkReader) externSheet(b *Book, body []byte) {
	if len(body) < 2 {
		return
	}
	n := int(le.Uint16(body))
	for body = body[2:]; n > 0 && len(body) >= 6; n, body = n-1, body[6:] {
		if len(l.xti) >= warn.MaxSheetRefs {
			b.docLost.Add(warn.CapSheetRefs, 1)
			continue
		}
		l.xti = append(l.xti, ptg.XTI{Link: int32(le.Uint16(body)), First: int32(int16(le.Uint16(body[2:]))), Last: int32(int16(le.Uint16(body[4:])))})
	}
}

// name reads a Lbl record, which starts at offset at of the stream: a
// defined name and its formula ([MS-XLS] 2.4.150).
func (l *linkReader) name(b *Book, c *cursor, at int) {
	body := c.b
	if len(body) < 15 {
		l.names = append(l.names, rawName{})
		return
	}
	if len(l.names) >= warn.MaxNames {
		b.lost.Add(warn.CapNames, 1)
		return
	}
	const fBuiltin = 0x0020
	flags, cch, cce, sheet := le.Uint16(body), int(body[3]), int(le.Uint16(body[4:])), int(le.Uint16(body[8:]))
	var raw []byte
	var ok bool
	if b.biff5 {
		// The name: bytes in the workbook's code page.
		c.b = body[14:]
		raw, ok = c.bytes(reuse(l.raw), cch)
	} else {
		// The name: a byte of flags and the characters.
		c.b = body[15:]
		raw, ok = c.chars(reuse(l.raw), cch, body[14]&1 != 0)
	}
	l.raw = raw
	// The record, and the CONTINUE records its name ran on into.
	n := rawName{sheet: sheet, at: at, n: c.next - at}
	if ok {
		if flags&fBuiltin != 0 && len(raw) == 1 && int(raw[0]) < len(builtinNames) {
			n.name = "_xlnm." + builtinNames[raw[0]]
		} else {
			var name string
			name, n.cleaned = clean.StringCounts(raw, clean.Prose)
			n.name = b.lost.Name(name)
		}
		rest := c.b
		if cce <= len(rest) {
			n.rgce, n.extra = rest[:cce], rest[cce:]
		}
	}
	// A name that is not read still takes its number.
	l.names = append(l.names, n)
}

// finish makes of what was gathered the workbook's formula context, and
// reads the formulas of its names back.
func (l *linkReader) finish(b *Book) {
	f := &b.formulas
	f.Sheets, f.Links, f.XTI = l.sheets, l.links, l.xti
	f.Prepare()
	f.Names = make([]string, len(l.names))
	for i, n := range l.names {
		f.Names[i] = n.name
		// A formula that gives a name marks it, as it marks the names of
		// another workbook; where the stored part gives the name, it is
		// counted there (below).
		if m := b.mark(n.cleaned); m != 0 {
			if f.NameMarks == nil {
				f.NameMarks = make([]int32, len(l.names))
			}
			f.NameMarks[i] = m
		}
	}
	for i, n := range l.names {
		if n.name == "" {
			continue
		}
		if len(n.rgce) == 0 {
			continue // a name with no formula: of a macro's procedure
		}
		text, cleaned, ok := formulaText(n.rgce, n.extra, f, ptg.Place{})
		if !ok || text == "" {
			b.unreadNames++
			continue
		}
		name := n.name
		// A name local to a sheet has the sheet's name in front.
		if n.sheet >= 1 && n.sheet <= len(l.sheets) {
			name = l.sheets[n.sheet-1] + "!" + name
		}
		formula, counts := blockFormula(text)
		cleaned.Add(counts)
		cleaned.Add(n.cleaned)
		if f.NameMarks != nil && f.NameMarks[i] != 0 {
			b.marks[f.NameMarks[i]-1] = clean.Counts{}
		}
		b.names = append(b.names, definedName{name: name, formula: formula, cleaned: cleaned, at: n.at, n: n.n})
	}
}

// readStored reads the stored part: the defined names, the formulas of
// each macro sheet, and the code of the VBA project. A defined name
// records the bytes of its Lbl record in the workbook's stream, and a
// macro sheet those of its records that were read, from its BOF record.
func (b *Book) readStored(ctx context.Context, index int) *unit.Result {
	p := stored.NewPart(ctx, index+1)
	p.Lost.Merge(&b.lost)
	var once given
	give := func(c counted) {
		p.Lost.Cleaned(c.Counts)
		once.add(c)
	}
	for _, n := range b.names {
		if !p.Add(gofastcore.Block{Kind: gofastcore.KindParagraph, Text: n.name + ": " + n.formula,
			Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredDefinedName, gofastcore.AttrName: n.name},
			Loc:   b.recordLoc(n.at, n.n)}) {
			break
		}
		give(n.cleaned)
	}
	unread := 0
	for _, ref := range b.refs {
		if p.Full() || ctx.Err() != nil {
			break
		}
		if ref.kind != dtMacro {
			continue
		}
		code, cleaned, missed, size := b.macroCode(ref, p.Room().Left())
		unread += missed
		if code == "" {
			continue
		}
		if p.Add(gofastcore.Block{Kind: gofastcore.KindCode, Text: code,
			Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredMacro, gofastcore.AttrName: ref.name}, Language: "excel4",
			Loc: b.recordLoc(ref.pos, size)}) {
			give(cleaned)
		}
	}
	if b.cfg.Stored != nil {
		b.cfg.Stored(ctx, p)
	}
	// The records of pivot caches whose source is gone, after the
	// properties and the macros, as go-fast-ooxml gives them.
	b.readCaches(p)
	limited := p.Finish()
	res := &unit.Result{Part: p.Part, Tally: unit.Tally{Damaged: p.Damaged, Limited: limited, Given: once.list()}}
	if unread > 0 {
		res.Unread = map[string]int{unreadFormula: unread}
	}
	p.CountUnread(&res.Tally)
	return res
}

// macroCode returns the formulas of a macro sheet, one cell to a line
// ("A1\t=ECHO(FALSE)"), as Excel shows them when it shows formulas, up to
// about room bytes, what cleaning counted in them, and how many of its
// formulas could not be read back.
// size is how many bytes of the stream its records that were read take,
// from its BOF record: to its EOF record, where it is read to its end.
func (b *Book) macroCode(ref sheetRef, room int64) (code string, cleaned counted, missed, size int) {
	var sb strings.Builder
	sh := &sheet{b: b}
	sh.c.cp = b.cp
	c := &sh.c
	start := b.at(c, ref.pos)
	if typ, ok := c.record(start); !ok || typ != recBOF {
		return "", cleaned, 0, 0
	}
	depth := 0
	for int64(sb.Len()) < room {
		typ, ok := c.record(c.next)
		if !ok {
			break
		}
		switch {
		case typ == recBOF:
			depth++
		case typ == recEOF && depth > 0:
			depth--
		case typ == recEOF:
			return sb.String(), cleaned, missed, c.next - start
		case depth > 0:
		case typ == recFormula || typ == recFormula3 || typ == recFormula4:
			if len(c.b) < 22 {
				continue
			}
			row, col := int32(le.Uint16(c.b)), int32(le.Uint16(c.b[2:]))
			text, counts, state := sh.recordFormula(c.b, row, col)
			if state == formulaWaits {
				// The formula is shared: it follows.
				text, counts, state = sh.sharedAfter(row, col)
			}
			if state != formulaRead {
				missed++
				continue
			}
			cleaned.add(counts)
			if sb.Len() > 0 {
				sb.WriteByte('\n')
			}
			sb.WriteString(grid.CellName(row, col))
			sb.WriteString("\t=")
			sb.WriteString(strings.ReplaceAll(text, "\n", " "))
		}
	}
	return sb.String(), cleaned, missed, c.next - start
}
