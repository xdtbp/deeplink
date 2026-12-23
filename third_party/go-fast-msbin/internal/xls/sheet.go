package xls

import (
	"cmp"
	"context"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/numfmt"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/numtext"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// arena holds the text of a sheet's cells in pieces, so that a cell
// costs no allocation of its own. A piece is never moved once text has
// been cut from it. The pieces grow from small to large: most sheets are
// small, and a large piece for each would be most of what a workbook of
// many small sheets allocates.
type arena struct {
	b    strings.Builder
	next int // the size of the next piece
}

const (
	arenaFirst = 4 << 10
	arenaPiece = 256 << 10
)

func (a *arena) put(p []byte) string {
	if len(p) == 0 {
		return ""
	}
	if a.b.Cap()-a.b.Len() < len(p) {
		a.next = min(max(2*a.next, arenaFirst), arenaPiece)
		a.b = strings.Builder{}
		a.b.Grow(max(a.next, len(p)))
	}
	start := a.b.Len()
	a.b.Write(p)
	return a.b.String()[start:]
}

// pos is the place of a cell on its sheet.
type pos struct{ row, col int32 }

func before(a, b pos) bool { return a.row < b.row || a.row == b.row && a.col < b.col }

// detail is what a cell holds besides its text, before its table is made.
type detail struct {
	at             pos
	formula, value string
	typ            gofastcore.CellType
	// cell is the cell's record among the sheet's cells
	// (grid.Sheet.Cells). Of a cell that shows nothing (sheet.blanks),
	// which has none there, it is the number its formula is counted under
	// (sheet.reads), or 0.
	cell int32
}

// comment is a note on a cell: where it is, who wrote it, and the number
// of the drawing object that holds its text.
type comment struct {
	row, col int32
	author   string
	obj      uint16
	cleaned  clean.Counts // what cleaning counted in the author's name
}

// sheet reads one sheet. Each sheet is read by one goroutine and shares
// nothing that changes with the others, apart from the workbook's
// budgets.
type sheet struct {
	b     *Book
	ctx   context.Context
	part  gofastcore.Part
	g     grid.Sheet
	c     cursor
	size  int // the bytes of the sheet's records, at most
	start int // where its records begin in the cursor's data
	base  int // where the cursor's data begins in the workbook's stream
	recAt int // where the record being read begins in the cursor's data

	lost   warn.Lost
	capped bool
	text   arena
	room   *gofastcore.TextBudget
	raw    []byte        // a string being read
	out    []byte        // a value being formatted
	shown  *numfmt.Cache // what the formats made of the sheet's recent numbers
	sym    []byte        // text being translated from a symbol font

	// The row being read: the cells of a row are charged to the budgets
	// together.
	rowAt          int32
	rowFirst       int          // the index of its first cell
	rowBytes       int64        // the text of its cells, and of their entries
	pending        int64        // text of the cells read and not yet in tables
	last           pos          // the place of the last cell kept
	cleaned        clean.Counts // what cleaning counted in the text given (go-fast-core's clean)
	unmapped       int          // codes of symbol fonts with no character
	unread         map[string]int
	unreadFormulas int  // formulas that could not be read back
	macros         bool // the sheet is a sheet of macros
	external       int  // pictures linked to files outside the workbook
	controls       int  // ActiveX controls (Obj records with FtPioGrbit.fCtl)
	cutOff         bool // the records break off before their end
	notSheet       bool // the workbook lists the sheet and does not hold it
	cancelled      bool

	// A formula whose result is a string: the string follows in a record
	// of its own.
	strAt      pos
	strStyle   *cellStyle
	strWait    bool
	strFormula string
	strRead    *counted // what cleaning counted in strFormula, or nil
	// What cleaning counted in the text and the formula of the cell whose
	// record is being read, nil for nothing, as of nearly every cell; in those of the cells read, until a table
	// gives them (grid.Cell.Read), with the names their formulas give;
	// and what the sheet gives that is counted once for the document
	// (counts.go).
	textRead, formulaRead *counted
	reads                 []cellRead
	readMarks             map[int32][]int32
	once                  given
	// Formula records that state no result that can be read, which
	// [MS-XLS] does not allow: one whose result is text with no String
	// record after it (stringMissing), and one whose result is of no
	// kind the format has. The file is read as written, the cell showing
	// nothing, and each is counted for input.repaired.
	noString, badResult int
	// Records of the sheet that [MS-XLS] does not allow and that give no
	// cell: a String record where no formula awaits one (2.4.268: it is
	// the result of the formula before it), and a record of a cell that
	// is too short for a cell to be read from it (shortRecord). They are
	// passed over, and each is counted for input.repaired.
	strayString, shortCell int
	// drawn is what there is to say of the drawings of Windows shown.
	drawn *metafile.Remarks
	// emptyTables is how many of the part's blocks are tables of cells
	// that show nothing (Options.Cells): they are not text the sheet
	// shows (finish).
	emptyTables int

	// The formula of the cell whose record is being read, with
	// Options.Cells, and the shared formulas of the sheet
	// (cellformula.go).
	formula string
	shared  map[pos]sharedFormula
	waiting *detailRef // the cell whose formula is the shared one that follows

	details         []detail
	detailsUnsorted bool
	// blanks are the details of cells that show nothing (blankDetail),
	// in the order they were read; blankOf has the number of the table
	// each is of, 0 for none (Claim).
	blanks  []detail
	blankOf []int32
	// empties are the places of the records of cells that show nothing,
	// with or without Options.Cells; twice counts the records of cells
	// left out because another record writes the same cell (blocks).
	empties []pos
	twice   int
	linkAt  map[pos]string
	links   []link

	// What floats over the sheet (drawing.go, chart.go).
	shape     shape
	artAt     int64      // how far into the sheet's drawing its pieces have come
	artGroups []artGroup // the groups of the drawing that the shape being read is in
	shapeOwn  bool       // the shape being read is its group's own
	floating  []grid.Placed
	// tableCuts is the tables the text limit fell in, for its warning.
	tableCuts  warn.TableCuts
	shapesFull bool    // there is no room for more of it
	charts     int     // the charts read
	chartRead  counted // what cleaning counted in what the chart read last gives
	// chartLoc is the location of the blocks of a sheet that is a chart.
	chartLoc gofastcore.Location
	lookedUp int64 // bytes of sheets read over again for their data

	// A reading for the cells of some ranges only (chart.go).
	only        []grid.Rect
	found       map[pos]string
	foundCut    bool         // the bound on them (maxChartCells) left some out
	nameCleaned clean.Counts // what cleaning counted in the sheet's name
	index       int          // the sheet's place among the BoundSheet records
	sawImage    bool         // the sheet has pictures that were not asked for
	budget      bool         // the limit on decoded bytes was reached

	// The pivot tables the sheet declares.
	declared []grid.Declared

	// Drop-down lists and the messages of validations (validation.go).
	lists      []choiceList
	messages   []validationMessage
	listRanges int // the ranges of all of them

	// Page headers and footers (headers.go).
	pages    [pageTexts]pageText
	sawPages bool // the HeaderFooter record was read
	inView   bool // the records are a custom view's

	// Comments: the notes, and the text of the drawing objects they
	// name.
	notes    []comment
	noteText map[uint16]string
	noteRead map[uint16]clean.Counts // what cleaning counted in it, for the few with any
	objID    uint16
	objNote  bool
}

// link is a hyperlink of a range of cells.
type link struct {
	at   grid.Rect
	href string
}

// A link over a range of more cells than this is kept as a range and
// looked up, not spread over its cells.
const linkSpread = 1 << 12

// A cell takes fourteen bytes of a sheet's records at least, six in a
// run of numbers; room is made at once for no more than two million.
const (
	minCellBytes = 14
	maxReserve   = 2 << 20
)

var (
	textTrue  = "TRUE"
	textFalse = "FALSE"
)

// errorText is what a cell shows for an error value ([MS-XLS] 2.5.11).
func errorText(code byte) string {
	switch code {
	case 0x00:
		return "#NULL!"
	case 0x07:
		return "#DIV/0!"
	case 0x0F:
		return "#VALUE!"
	case 0x17:
		return "#REF!"
	case 0x1D:
		return "#NAME?"
	case 0x24:
		return "#NUM!"
	case 0x2A:
		return "#N/A"
	case 0x2B:
		return "#GETTING_DATA"
	}
	return "#ERR" + strconv.Itoa(int(code))
}

// NumberCache is how many of a sheet's recent numbers are remembered
// as their formats showed them (numfmt.Cache). A sheet repeats itself,
// the same amount or date down a column, and a number shown before is
// then copied and not worked out again: seven numbers in ten of the
// corpus. Each sheet being read holds one cache, of 368 KB at most when
// a sheet has filled it; most sheets leave it at a few kilobytes. Zero
// is no cache. It is a variable so that a benchmark can measure what
// the cache gives; nothing else changes it.
var NumberCache = 4096

// numberCache is a cache kept from one sheet to the next, with the
// size it was made for.
type numberCache struct {
	entries int
	shown   *numfmt.Cache
}

var numberCaches sync.Pool

// sheet reads the sheet with the given index.
func (b *Book) sheet(ctx context.Context, index int) *sheet {
	ref := b.refs[index]
	sh := &sheet{b: b, ctx: ctx, unread: map[string]int{}, rowAt: -1, last: pos{-1, -1}, index: ref.place, nameCleaned: ref.clean}
	sh.c.cp = b.cp
	if n := NumberCache; n > 0 {
		held, _ := numberCaches.Get().(*numberCache)
		if held == nil || held.entries != n {
			held = &numberCache{entries: n, shown: numfmt.NewCache(n)}
		}
		sh.shown = held.shown
		// The cache is emptied before it is put back, so that it does
		// not keep the workbook's formats while it waits.
		defer func() {
			sh.shown = nil
			held.shown.Reset()
			numberCaches.Put(held)
		}()
	}
	start := b.at(&sh.c, ref.pos)
	sh.base = ref.pos - start
	sh.room = gofastcore.TextBudgetFrom(ctx)
	sh.g.Room, sh.g.Given = sh.room, sh.giveRead
	part := &sh.part
	part.Kind, part.Number, part.Name = gofastcore.PartSheet, index+1, ref.name
	if ref.hidden {
		part.Display = gofastcore.DisplayHidden
	}
	switch ref.kind {
	case dtChart:
		// A sheet that is a chart: its blocks have no place on a sheet
		// of cells. Their location is the sheet's records in the
		// workbook's stream, from its BOF record to its EOF record, as a
		// macro sheet's code has (formulas.go), and as go-fast-ooxml
		// gives the blocks of a chart sheet the part that holds the
		// chart's frame.
		if typ, ok := sh.c.record(start); !ok || typ != recBOF {
			sh.notSheet = true
		} else {
			sh.c.record(start)
			if ch := sh.readChart(); ch != nil {
				sh.chartLoc = b.recordLoc(ref.pos, sh.c.next-start)
				sh.chartBlocks(ch, 0, 0, false, false)
			}
		}
	default:
		sh.macros = ref.kind == dtMacro
		// The sheet's records end where those of the next begin.
		end := b.size
		for _, other := range b.refs {
			if other.pos > ref.pos && other.pos < end {
				end = other.pos
			}
		}
		sh.size = max(end-ref.pos, 0)
		sh.read(start)
	}
	if sh.notSheet {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the workbook lists the sheet but does not contain it")
	} else {
		sh.blocks()
	}
	sh.finish()
	return sh
}

// result is what reading the sheet gave.
func (sh *sheet) result() *unit.Result {
	if sh.unreadFormulas > 0 {
		sh.unread[unreadFormula] += sh.unreadFormulas
		sh.unreadFormulas = 0
	}
	res := &unit.Result{Part: sh.part, Marks: &sh.b.pics.Marks, Tally: unit.Tally{
		Unread: sh.unread, Macros: sh.macros, External: sh.external, Twice: sh.twice,
		NoString: sh.noString, BadResult: sh.badResult, StrayString: sh.strayString, ShortCell: sh.shortCell,
		Limited:     sh.capped || sh.budget || sh.g.Cut != "",
		NameCleaned: sh.nameCleaned, Given: sh.once.list(), Drawings: sh.drawn,
	}}
	if sh.controls > 0 {
		res.Active = []gofastcore.Active{unit.Count(unit.ActiveXControl, sh.controls)}
	}
	return res
}

// read reads the records of the sheet, from its BOF record at offset at
// to its EOF.
func (sh *sheet) read(at int) {
	c := &sh.c
	sh.start = at
	typ, ok := c.record(at)
	if !ok || typ != recBOF {
		sh.notSheet = true
		return
	}
	depth := 0 // inside the records of a chart placed on the sheet
	ended := false
	for n := 0; ; n++ {
		sh.recAt = c.next
		typ, ok := c.record(c.next)
		if !ok {
			sh.cutOff = true
			break
		}
		if n&4095 == 4095 && sh.ctx.Err() != nil {
			sh.cancelled = true
			break
		}
		if depth > 0 {
			switch typ {
			case recBOF:
				depth++
			case recEOF:
				depth--
			}
			continue
		}
		if typ == recEOF {
			ended = true
			break
		}
		ok = sh.record(typ)
		// A cell's formula is its record's, as what cleaning counted is:
		// a cell that was not kept leaves none to the next.
		sh.formula = ""
		if sh.textRead != nil || sh.formulaRead != nil {
			sh.textRead, sh.formulaRead = nil, nil
		}
		if !ok {
			break
		}
	}
	if c.short {
		sh.cutOff = true
	}
	if ended && sh.strWait {
		// The sheet ends, and the String record of its last formula has
		// not come. A sheet that breaks off or is cut off may have lost
		// it, and is not said to lack it.
		sh.stringMissing()
	}
	sh.endRow()
}

// record reads one record of the sheet. It reports false where reading
// is to stop: a limit was reached, or the sheet is not one of cells.
func (sh *sheet) record(typ uint16) bool {
	c := &sh.c
	b := c.b
	// A cell's record begins with its row, its column and its format.
	cell := func(need int) (row, col int32, style *cellStyle, ok bool) {
		if len(b) < need {
			sh.shortRecord()
			return 0, 0, nil, false
		}
		return int32(le.Uint16(b)), int32(le.Uint16(b[2:])), sh.b.style(le.Uint16(b[4:])), true
	}
	if sh.only != nil {
		// A reading for cells: nothing else of the sheet is wanted.
		switch typ {
		case recMsoDrawing, recObj, recTxo, recNote, recDV, recHLink, recMergeCells, recRow, recColInfo, recDimensions, recWsBool, recSxView,
			recHeader, recFooter, recHeaderFooter, recUserSViewBegin, recUserSViewEnd:
			return true
		}
	}
	switch typ {
	case recLabelSST:
		if row, col, style, ok := cell(10); ok {
			return sh.sharedStr(row, col, style, le.Uint32(b[6:]))
		}
	case recRK:
		if row, col, style, ok := cell(10); ok {
			return sh.number(row, col, style, rk(le.Uint32(b[6:])))
		}
	case recNumber:
		if row, col, style, ok := cell(14); ok {
			return sh.number(row, col, style, math.Float64frombits(le.Uint64(b[6:])))
		}
	case recMulRK:
		// A row, the first column, a format and a value for each cell,
		// and the last column.
		if len(b) < 12 {
			sh.shortRecord()
			break
		}
		row, col := int32(le.Uint16(b)), int32(le.Uint16(b[2:]))
		for cells := b[4 : len(b)-2]; len(cells) >= 6; cells, col = cells[6:], col+1 {
			if !sh.number(row, col, sh.b.style(le.Uint16(cells)), rk(le.Uint32(cells[2:]))) {
				return false
			}
		}
	case recBoolErr:
		if row, col, _, ok := cell(8); ok {
			text, kind := textFalse, gofastcore.CellBool
			switch {
			case b[7] != 0:
				text, kind = errorText(b[6]), gofastcore.CellError
			case b[6] != 0:
				text = textTrue
			}
			return sh.add(row, col, text, 0, kind, "")
		}
	case recFormula, recFormula3, recFormula4:
		// The result is a number, or, where its last two bytes are all
		// ones, a string that follows, a truth value, an error or the
		// empty string ([MS-XLS] 2.5.133).
		row, col, style, ok := cell(14)
		if !ok {
			break
		}
		if sh.strWait {
			// The formula before this one states a result of text, and
			// no String record came.
			sh.stringMissing()
		}
		sh.formula, sh.formulaRead = "", nil
		if sh.b.opts != nil && sh.b.opts.Cells {
			sh.cellFormula(b, row, col)
		}
		res := b[6:14]
		if le.Uint16(res[6:]) != 0xFFFF {
			return sh.number(row, col, style, math.Float64frombits(le.Uint64(res)))
		}
		switch res[0] {
		case 0:
			sh.strAt, sh.strStyle, sh.strWait, sh.strFormula = pos{row, col}, style, true, sh.formula
			sh.strRead = sh.formulaRead
			sh.formula, sh.formulaRead = "", nil
		case 1:
			text := textFalse
			if res[2] != 0 {
				text = textTrue
			}
			return sh.add(row, col, text, 0, gofastcore.CellBool, "")
		case 2:
			return sh.add(row, col, errorText(res[2]), 0, gofastcore.CellError, "")
		case 3:
			// The empty string: the cell shows nothing.
			return sh.blankDetail(row, col, gofastcore.CellText, "")
		default:
			// No kind of result the format has ([MS-XLS] 2.5.133: the
			// byte is 0 to 3). The file states no result that can be
			// read, and none is made up: the cell shows nothing, and
			// keeps its formula (Options.Cells) in an entry with no type
			// and no value.
			sh.badResult++
			return sh.blankDetail(row, col, gofastcore.CellUnset, "")
		}
	case recBlank:
		// An empty cell holds a format and nothing to read; its record
		// is looked at only for its length ([MS-XLS] 2.4.20: a row, a
		// column and a format).
		if len(b) < 6 {
			sh.shortRecord()
		}
	case recMulBlank:
		// A row, the first column, a format for each cell, and the last
		// column ([MS-XLS] 2.4.174).
		if len(b) < 8 {
			sh.shortRecord()
		}
	case recString:
		if !sh.strWait {
			// No formula awaits it: the one before it states a result
			// that is not text, or has had its String record, or there
			// is none. It gives the result of no cell.
			sh.strayString++
			break
		}
		sh.strWait = false
		raw, _ := c.str(reuse(sh.raw))
		sh.raw = raw
		sh.formula, sh.formulaRead = sh.strFormula, sh.strRead
		return sh.str(sh.strAt.row, sh.strAt.col, sh.strStyle, sh.cellText(raw), gofastcore.CellText)
	case recShrFmla:
		sh.sharedFormula(b)
	case recArray:
		sh.arrayFormula(b)
	case recLabel, recRString:
		// The cell, and the length of its text: in 16 bits, and from
		// Excel 97 on a byte of flags after them ([MS-XLS] 2.4.148,
		// 2.5.294). The record of a workbook of Excel 5 or 95 whose text
		// is empty has no ninth byte, and is whole.
		need := 9
		if sh.b.biff5 {
			need = 8
		}
		if row, col, style, ok := cell(need); ok && len(b) >= 9 {
			c.b = b[6:]
			raw, _ := c.str(reuse(sh.raw))
			sh.raw = raw
			return sh.str(row, col, style, sh.cellText(raw), gofastcore.CellUnset)
		}
	case recRow:
		// A row of no height is hidden ([MS-XLS] 2.4.221, fDyZero).
		if len(b) >= 16 && le.Uint16(b[12:])&0x0020 != 0 {
			sh.g.HiddenRows = append(sh.g.HiddenRows, int32(le.Uint16(b)))
		}
	case recColInfo:
		if len(b) >= 10 && le.Uint16(b[8:])&0x0001 != 0 {
			lo, hi := int32(le.Uint16(b)), int32(le.Uint16(b[2:]))
			if lo <= hi {
				sh.g.HiddenCols = append(sh.g.HiddenCols, grid.Span{Lo: lo, Hi: min(hi, grid.MaxCols-1)})
			}
		}
	case recMergeCells:
		if len(b) < 2 {
			break
		}
		refs := b[2:]
		for n := int(le.Uint16(b)); n > 0 && len(refs) >= 8; n, refs = n-1, refs[8:] {
			if len(sh.g.Merges) >= warn.MaxMerges {
				sh.lost.Add(warn.CapMerges, 1)
				continue
			}
			r := grid.Rect{R0: int32(le.Uint16(refs)), R1: int32(le.Uint16(refs[2:])), C0: int32(le.Uint16(refs[4:])), C1: int32(le.Uint16(refs[6:]))}
			if r.R0 <= r.R1 && r.C0 <= r.C1 {
				sh.g.Merges = append(sh.g.Merges, r)
			}
		}
	case recDimensions:
		// The rows and columns the sheet's cells lie in ([MS-XLS]
		// 2.4.90): room is made for its cells at once, as many as that
		// area and the bytes of the sheet's records can hold, so that
		// the list of them is not grown and copied as it fills.
		if len(b) >= 10 && len(sh.g.Cells) == 0 {
			rows := int64(le.Uint16(b[2:])) - int64(le.Uint16(b))
			cols := int64(le.Uint16(b[6:])) - int64(le.Uint16(b[4:]))
			if len(b) >= 12 {
				// As Excel 97 and later write it, with rows in 32 bits.
				rows = int64(le.Uint32(b[4:])) - int64(le.Uint32(b))
				cols = int64(le.Uint16(b[10:])) - int64(le.Uint16(b[8:]))
			}
			if n := min(rows*cols, int64(sh.size/minCellBytes), maxReserve, sh.cellRoom()); rows > 0 && cols > 0 && n > 0 {
				sh.g.Cells = make([]grid.Cell, 0, n)
			}
		}
	case recWsBool:
		// A dialog sheet is a worksheet marked as one: what is on it is
		// controls, not cells ([MS-XLS] 2.4.351, fDialog).
		if len(b) >= 2 && le.Uint16(b)&0x0010 != 0 {
			sh.unread[unit.UnreadDialogSheets]++
			return false
		}
	case recBOF:
		// The records of a chart placed on the sheet, after the object
		// that places it.
		if sh.only != nil {
			// A reading for cells: the chart's records are passed over.
			for depth := 1; depth > 0; {
				typ, ok := c.record(c.next)
				if !ok {
					return false
				}
				switch typ {
				case recBOF:
					depth++
				case recEOF:
					depth--
				}
			}
			break
		}
		ch := sh.readChart()
		if ch == nil {
			return false
		}
		sh.chartBlocks(ch, sh.shape.row, sh.shape.col, true, sh.shape.hidden())
	case recHLink:
		if sh.b.opts != nil && sh.b.opts.Spans {
			sh.hyperlink(b)
		}
	case recMsoDrawing:
		sh.drawing(b)
	case recObj:
		if sh.b.biff5 {
			sh.object5(b)
		} else {
			sh.object(b)
		}
	case recTxo:
		if sh.objNote {
			sh.textObject(b)
		} else {
			sh.shapeText(b)
		}
	case recNote:
		if sh.b.biff5 {
			sh.note5(b)
		} else {
			sh.note(b)
		}
	case recDV:
		sh.validation(b)
	case recHeader:
		sh.headerFooter(pageHeaderOdd, b, sh.recAt)
	case recFooter:
		sh.headerFooter(pageFooterOdd, b, sh.recAt)
	case recHeaderFooter:
		sh.headerFooterPages(b, sh.recAt)
	case recUserSViewBegin:
		sh.inView = true
	case recUserSViewEnd:
		sh.inView = false
	case recSxView:
		// A pivot table: the cells it fills, the first row of its values
		// and its name ([MS-XLS] 2.4.313). Its cells are cells of the
		// sheet; the table says which, and that they are one table.
		if len(b) < 44 {
			break
		}
		if len(sh.declared) >= warn.MaxPivotTables {
			sh.lost.Add(warn.CapPivotTables, 1)
			break
		}
		t := grid.Declared{Role: gofastcore.RolePivot,
			At: grid.Rect{R0: int32(le.Uint16(b)), R1: int32(le.Uint16(b[2:])), C0: int32(le.Uint16(b[4:])), C1: int32(le.Uint16(b[6:]))}}
		if t.At.R0 > t.At.R1 || t.At.C0 > t.At.C1 || t.At.C1 >= grid.MaxCols {
			break
		}
		// The rows above the first row of values are its headers: the
		// labels of the column fields.
		if first := int32(le.Uint16(b[10:])); first > t.At.R0 {
			t.HeaderRows = int(min(first-t.At.R0, t.At.R1-t.At.R0+1))
		}
		if cch := int(le.Uint16(b[40:])); cch > 0 && len(b) > 44 {
			var raw []byte
			if sh.b.biff5 {
				c.b = b[44:]
				raw, _ = c.bytes(reuse(sh.raw), cch)
			} else {
				c.b = b[45:]
				raw, _ = c.chars(reuse(sh.raw), cch, b[44]&1 != 0)
			}
			sh.raw = raw
			name, counts := clean.StringCounts(raw, clean.Prose)
			t.Name = sh.lost.Name(name)
			if t.Name == "" {
				sh.cleaned.Add(counts) // nothing is left of it: no block gives it
			} else {
				t.Read = sh.keepRead(0, kept(counted{Counts: counts}))
			}
		}
		sh.declared = append(sh.declared, t)
	}
	return true
}

// shortRecord counts a record of a cell that is too short for a cell to
// be read from it: shorter than the part every record of its kind has
// ([MS-XLS] 2.4: the cell's row, column and format, and what its kind
// holds after them). It is passed over, as before, and counted for
// input.repaired. A record that the end of the stream cuts is not
// counted: the sheet is said to be cut off (part.failed), and the file
// may have lost the rest of the record.
func (sh *sheet) shortRecord() {
	if !sh.c.short {
		sh.shortCell++
	}
}

// rk is the number an RK value stands for ([MS-XLS] 2.5.217): thirty bits
// of an integer or of the high end of a floating-point number, and two
// flags, one of which divides by a hundred.
func rk(v uint32) float64 {
	var f float64
	if v&2 != 0 {
		f = float64(int32(v) >> 2)
	} else {
		f = math.Float64frombits(uint64(v&^3) << 32)
	}
	if v&1 != 0 {
		f /= 100
	}
	return f
}

// cellText puts text read from a record into the shared model's form:
// valid UTF-8, no control characters, ligatures expanded. White space at
// its ends is kept: it is what the cell holds.
func (sh *sheet) cellText(raw []byte) string {
	if clean.Plain(raw) {
		return sh.text.put(raw)
	}
	out, n := clean.AppendCounts(reuse(sh.out), raw, clean.Ligatures)
	sh.out = out
	if n != (clean.Counts{}) {
		sh.readText().Add(n)
	}
	return sh.text.put(out)
}

// str adds a cell of text, as its format shows it. kind is CellText for
// the result of a formula, and unset for text the cell holds.
func (sh *sheet) str(row, col int32, style *cellStyle, text string, kind gofastcore.CellType) bool {
	if text == "" {
		if sh.textRead != nil {
			sh.give(*sh.textRead) // nothing is left of it: no block gives it
		}
		return sh.blankDetail(row, col, kind, "")
	}
	var hidden gofastcore.Display
	if style.symbol != symbol.None {
		var missing int
		sh.sym, missing = style.symbol.Translate(reuse(sh.sym), []byte(text))
		sh.unmapped += missing
		text = sh.text.put(sh.sym)
	}
	if !style.format.PlainText() {
		out, result := style.format.TextKept(reuse(sh.out), text)
		sh.out = out
		text, hidden = sh.text.put(out), blank(result)
	}
	return sh.add(row, col, text, hidden, kind, "")
}

// sharedStr adds a cell that holds a shared string.
func (sh *sheet) sharedStr(row, col int32, style *cellStyle, index uint32) bool {
	text := sh.b.shared(index)
	if len(sh.b.dirty) > 0 {
		if n := sh.b.dirtyOf(index); n != 0 {
			sh.readText().shared = n
		}
	}
	runs, rich := sh.b.rich[index]
	if !rich {
		return sh.str(row, col, style, text, gofastcore.CellUnset)
	}
	// A string that changes font partway: the cell's font up to the first
	// change, and each run's font from there. A piece in a symbol font is
	// codes of that font.
	out := reuse(sh.sym)
	at, font := 0, style.symbol
	for i := 0; i <= len(runs); i++ {
		end := len(text)
		if i < len(runs) {
			end = min(int(runs[i].at), len(text))
		}
		if piece := text[at:end]; font != symbol.None {
			var missing int
			out, missing = font.Translate(out, []byte(piece))
			sh.unmapped += missing
		} else {
			out = append(out, piece...)
		}
		at = end
		if i < len(runs) {
			font = runs[i].font
		}
	}
	sh.sym = out
	plain := *style
	plain.symbol = symbol.None
	return sh.str(row, col, &plain, sh.text.put(out), gofastcore.CellUnset)
}

// blank is the reason a value that its format displays as nothing cannot
// be seen.
func blank(r numfmt.Result) gofastcore.Display {
	if r == numfmt.Blank {
		return gofastcore.DisplayHidden
	}
	return 0
}

// number adds a cell that holds a number, as its format shows it.
func (sh *sheet) number(row, col int32, style *cellStyle, v float64) bool {
	var hidden gofastcore.Display
	out := reuse(sh.out)
	kind := gofastcore.CellNumber
	if style.general {
		// Most numbers are whole and short, and General shows them as
		// their digits.
		if i := int64(v); float64(i) == v && i > -1e11 && i < 1e11 && (i != 0 || !math.Signbit(v)) {
			out = strconv.AppendInt(out, i, 10)
		} else {
			out = numfmt.AppendGeneral(out, v)
		}
	} else {
		var result numfmt.Result
		out, result = sh.shown.Number(style.format, out, v, sh.b.date1904)
		hidden = blank(result)
		if result == numfmt.Date {
			kind = gofastcore.CellDate
		}
	}
	sh.out = out
	if len(out) == 0 {
		// A format that shows nothing: the cell keeps its value.
		var buf [32]byte
		return sh.blankDetail(row, col, kind, string(numtext.Append(buf[:0], v)))
	}
	value := ""
	if sh.b.opts != nil && sh.b.opts.Cells {
		// The stored value, where the text does not show it in full,
		// as ECMAScript writes a number: "1234567", not "1.234567e+06".
		var buf [32]byte
		if full := numtext.Append(buf[:0], v); string(full) != string(out) {
			value = string(full)
		}
	}
	return sh.add(row, col, sh.text.put(out), hidden, kind, value)
}

// cellRoom is how many more cells the text limit has room for, at
// gofastcore.CellCost each, and those of one more row: the reading stops
// at the row that passes it (endRow), so no more room than that is made
// ahead for the cells of a sheet, however many its records could hold.
func (sh *sheet) cellRoom() int64 {
	return max(sh.room.Left()-sh.pending, 0)/gofastcore.CellCost + grid.MaxCols
}

// room4cells makes room for the cells still to come, where the room made
// at the start was not enough: as many as the rest of the sheet's records
// would hold at the size the cells read so far have had, so that the
// list is not copied again and again as it grows.
func (sh *sheet) room4cells() {
	n := len(sh.g.Cells)
	more := n/4 + 16
	if read := sh.c.next - sh.start; n > 0 && read > 0 && sh.size > read {
		rest := int64(sh.size-read) * int64(n) / int64(read)
		more = int(min(max(rest+rest/16, int64(more)), maxReserve, max(sh.cellRoom(), int64(more))))
	}
	sh.g.Cells = slices.Grow(sh.g.Cells, more)
}

// add keeps a cell. It reports false, having kept neither the cell nor
// the row before its own, where that row met a limit.
func (sh *sheet) add(row, col int32, text string, hidden gofastcore.Display, kind gofastcore.CellType, value string) bool {
	if text == "" {
		return true
	}
	if sh.only != nil {
		// A reading for the cells of some ranges: a chart's data.
		for _, r := range sh.only {
			if row >= r.R0 && row <= r.R1 && col >= r.C0 && col <= r.C1 {
				at := pos{row, col}
				if _, had := sh.found[at]; !had && len(sh.found) >= maxChartCells {
					sh.foundCut = true
				} else {
					// A chart's labels are trimmed, as go-fast-ooxml
					// trims those a chart keeps (its cache).
					sh.found[at] = strings.Clone(strings.TrimSpace(text))
				}
				break
			}
		}
		return true
	}
	if col >= grid.MaxCols {
		sh.lost.Add(warn.CapSheetCols, 1)
		return true
	}
	if row != sh.rowAt {
		if !sh.endRow() {
			return false
		}
		sh.rowAt, sh.rowFirst = row, len(sh.g.Cells)
	}
	at := pos{row, col}
	if !before(sh.last, at) {
		sh.g.Unsorted = true
	}
	sh.last = at
	sh.rowBytes += int64(len(text))
	if len(sh.g.Cells) == cap(sh.g.Cells) {
		sh.room4cells()
	}
	read := int32(0)
	if sh.textRead != nil || sh.formulaRead != nil {
		read = sh.keepRead(sh.keepRead(0, sh.textRead), sh.formulaRead)
	}
	sh.g.Cells = append(sh.g.Cells, grid.Cell{Text: text, Row: row, Col: col, Hidden: hidden, Read: read})
	if kind != gofastcore.CellUnset && sh.b.opts != nil && sh.b.opts.Cells {
		if n := len(sh.details); n > 0 && !before(sh.details[n-1].at, at) {
			sh.detailsUnsorted = true
		}
		sh.details = append(sh.details, detail{at: at, typ: kind, value: value, formula: sh.formula, cell: int32(len(sh.g.Cells) - 1)})
		// Its entry is what the table will hold, as its text is.
		sh.rowBytes += int64(gofastcore.DetailCost + len(value) + len(sh.formula))
		if sh.waiting != nil && sh.waiting.at == at {
			sh.waiting.index = len(sh.details) - 1
		}
	}
	sh.formula = ""
	return true
}

// blankDetail keeps, with Options.Cells, what a cell that shows nothing
// holds: the type of what it stores (kind), its stored value, and its
// formula, where it has one of them. A formula whose record states no
// result that can be read has no type and no value (kind unset). The
// cell has no text, and is not among the cells: a table whose rectangle
// takes in its place gives its entry (BlankDetails), and those no table
// takes in make tables of their own, of empty cells (grid.Regions). It
// is charged to the budgets as a cell with text is (endRow): once they
// have no room, no more are kept, and the sheet says why. It reports
// true: reading goes on.
func (sh *sheet) blankDetail(row, col int32, kind gofastcore.CellType, value string) bool {
	formula := sh.formula
	sh.formula = ""
	if sh.only != nil || col >= grid.MaxCols || sh.g.Cut != "" {
		return true
	}
	// Its place, to know whether another record writes the cell too.
	sh.empties = append(sh.empties, pos{row, col})
	if sh.b.opts == nil || !sh.b.opts.Cells {
		return true
	}
	at := pos{row, col}
	waits := sh.waiting != nil && sh.waiting.at == at
	if kind == gofastcore.CellUnset && formula == "" && !waits {
		return true // text the cell holds, which is empty: nothing
	}
	// The row before it is charged first: in the order of the rows, a
	// cell below takes no room from one above.
	if row != sh.rowAt && !sh.endRow() {
		return true
	}
	if sh.b.cells.Add(-1) < 0 {
		sh.g.Cut = "the limit on the number of cells (Extractor.MaxCells) was reached"
		return true
	}
	if sh.pending += int64(gofastcore.DetailCost + len(value) + len(formula)); sh.pending > sh.room.Left() {
		sh.g.Cut = warn.TextLimit
		return true
	}
	sh.blanks = append(sh.blanks, detail{at: at, typ: kind, value: value, formula: formula, cell: sh.keepRead(0, sh.formulaRead)})
	if waits {
		sh.waiting.index, sh.waiting.blank = len(sh.blanks)-1, true
	}
	return true
}

// stringMissing ends the wait for the String record of a formula whose
// result is text ([MS-XLS] 2.5.133, 2.4.127: the String record follows
// the formula's, after the Array, Table or ShrFmla record it may have)
// where none came before the next formula or the end of the sheet. The
// file states no result for the cell, and none is made up: the cell
// shows nothing, and keeps its formula (Options.Cells) in an entry with
// no type and no value. It is counted for input.repaired.
func (sh *sheet) stringMissing() {
	sh.strWait = false
	sh.noString++
	// A shared formula it waited for cannot come any more.
	sh.waiting = nil
	sh.formula, sh.formulaRead = sh.strFormula, sh.strRead
	sh.blankDetail(sh.strAt.row, sh.strAt.col, gofastcore.CellUnset, "")
}

// Claim makes the entries of the cells that show nothing in the rectangle
// r that are no table's yet those of the table with the given number
// (grid.Blanks).
func (sh *sheet) Claim(r grid.Rect, table int32) {
	for i := sh.blankFrom(r); i < len(sh.blanks) && sh.blanks[i].at.row <= r.R1; i++ {
		if at := sh.blanks[i].at; sh.blankOf[i] == 0 && at.col >= r.C0 && at.col <= r.C1 {
			sh.blankOf[i] = table
		}
	}
}

// blankFrom is the first of blanks at or after the first cell of r.
func (sh *sheet) blankFrom(r grid.Rect) int {
	from := pos{r.R0, r.C0}
	return sort.Search(len(sh.blanks), func(i int) bool { return !before(sh.blanks[i].at, from) })
}

// BlankDetails gives the entries in the rectangle r of the cells that show
// nothing and are of the table with the given number, 0 for those of
// none, placed from its first row and column, in reading order, and what
// they take from the text budget (grid.Blanks). give says that a block
// gives them: they are counted then. An entry has where its cell
// links to, with Options.Spans, as the entry of a cell with text has
// (Detail), and as go-fast-ooxml gives it; a cell that shows nothing and
// has a link and nothing else has no entry, there as here.
func (sh *sheet) BlankDetails(dst []gofastcore.CellDetail, r grid.Rect, table int32, give bool) ([]gofastcore.CellDetail, int64) {
	var bytes int64
	linked := sh.linkAt != nil || sh.links != nil
	for i := sh.blankFrom(r); i < len(sh.blanks) && sh.blanks[i].at.row <= r.R1; i++ {
		d := &sh.blanks[i]
		if sh.blankOf[i] != table || d.at.col < r.C0 || d.at.col > r.C1 {
			continue
		}
		if give {
			sh.giveRead(d.cell)
		}
		e := gofastcore.CellDetail{Row: int(d.at.row - r.R0), Col: int(d.at.col - r.C0), Formula: d.formula, Type: d.typ, Value: d.value}
		if linked {
			e.Href = sh.hrefOf(d.at)
		}
		dst = append(dst, e)
		bytes += int64(gofastcore.DetailCost + len(e.Href) + len(e.Formula) + len(e.Value))
	}
	return dst, bytes
}

// endRow charges the cells of the row just read to the document's
// budgets. It reports false, having dropped them and those of the row
// that show nothing, where there is no room.
func (sh *sheet) endRow() bool {
	n := len(sh.g.Cells) - sh.rowFirst
	bytes := sh.rowBytes
	sh.rowBytes = 0
	if sh.rowAt < 0 || n <= 0 {
		return true
	}
	drop := func(why string) bool {
		sh.g.Cells = sh.g.Cells[:sh.rowFirst]
		for len(sh.details) > 0 && sh.details[len(sh.details)-1].at.row == sh.rowAt {
			sh.details = sh.details[:len(sh.details)-1]
		}
		for len(sh.blanks) > 0 && sh.blanks[len(sh.blanks)-1].at.row == sh.rowAt {
			sh.blanks = sh.blanks[:len(sh.blanks)-1]
		}
		sh.g.Cut = why
		sh.rowAt = -1
		return false
	}
	if sh.b.cells.Add(-int64(n)) < 0 {
		return drop("the limit on the number of cells (Extractor.MaxCells) was reached")
	}
	// The text, and the entries of the cells, are taken from the budget
	// when the tables are made, with what their blocks, rows and cells
	// take; reading stops here once there could be no room for them.
	// What is counted is never more than the tables will take: the
	// row's RowCost (a row that keeps a cell is a row of one table at
	// least), each cell's CellCost and text, and DetailCost and the
	// strings of each entry.
	if sh.pending += gofastcore.RowCost + bytes + gofastcore.CellCost*int64(n); sh.pending > sh.room.Left() {
		sh.g.TextStop = true
		return drop(warn.TextLimit)
	}
	sh.g.LastKept = max(sh.g.LastKept, sh.rowAt+1)
	sh.rowFirst = len(sh.g.Cells)
	return true
}

// Detail gives what a cell holds besides its text (grid.Details).
func (sh *sheet) Detail(c *grid.Cell, row, col int) (gofastcore.CellDetail, bool) {
	out := gofastcore.CellDetail{Row: row, Col: col}
	at := pos{c.Row, c.Col}
	if sh.linkAt != nil || sh.links != nil {
		out.Href = sh.hrefOf(at)
	}
	if i := sort.Search(len(sh.details), func(i int) bool { return !before(sh.details[i].at, at) }); i < len(sh.details) && sh.details[i].at == at {
		d := &sh.details[i]
		out.Formula, out.Type, out.Value = d.formula, d.typ, d.value
	}
	return out, out.Href != "" || out.Formula != "" || out.Type != gofastcore.CellUnset
}

// blocks turns what was read into the part's blocks: the cells as
// tables, and the comments at their cells.
func (sh *sheet) blocks() {
	g := &sh.g
	if len(g.HiddenRows) > 1 {
		sort.Slice(g.HiddenRows, func(i, j int) bool { return g.HiddenRows[i] < g.HiddenRows[j] })
		rows := g.HiddenRows[:0]
		for i, r := range g.HiddenRows {
			if i == 0 || r != g.HiddenRows[i-1] {
				rows = append(rows, r)
			}
		}
		g.HiddenRows = rows
	}
	if g.Unsorted && len(sh.details) > 0 {
		// A cell that more than one record writes is read from its first
		// record (Order), and has that record's entry or none: not the
		// entry of a record left out.
		first := firstRecords(g.Cells)
		kept := sh.details[:0]
		for _, d := range sh.details {
			if d.cell >= 0 && int(d.cell) < len(first) && first[d.cell] {
				kept = append(kept, d)
			}
		}
		sh.details = kept
	}
	g.Order()
	sh.twice = g.Twice + sh.emptiesTwice()
	if sh.detailsUnsorted {
		sort.SliceStable(sh.details, func(i, j int) bool { return before(sh.details[i].at, sh.details[j].at) })
		kept := sh.details[:0]
		for i := range sh.details {
			if n := len(kept); n > 0 && kept[n-1].at == sh.details[i].at {
				continue
			}
			kept = append(kept, sh.details[i])
		}
		sh.details = kept
	}
	if len(sh.blanks) > 0 {
		// In reading order, the first of two at one place kept, as the
		// details of cells with text are.
		sort.SliceStable(sh.blanks, func(i, j int) bool { return before(sh.blanks[i].at, sh.blanks[j].at) })
		// A place that also has a cell with text (a file with two
		// records for one cell) keeps that cell, whose text the tables
		// give with or without Options.Cells, and not the entry.
		kept, j := sh.blanks[:0], 0
		for i := range sh.blanks {
			at := sh.blanks[i].at
			if d := &sh.blanks[i]; d.typ == gofastcore.CellUnset && d.formula == "" && d.value == "" {
				// A formula with no result that can be read, which waited
				// for a shared formula that did not come or cannot be read
				// back: there is nothing for an entry.
				continue
			}
			if n := len(kept); n > 0 && kept[n-1].at == at {
				continue
			}
			for j < len(g.Cells) && before(pos{g.Cells[j].Row, g.Cells[j].Col}, at) {
				j++
			}
			if j < len(g.Cells) && g.Cells[j].Row == at.row && g.Cells[j].Col == at.col {
				continue
			}
			kept = append(kept, sh.blanks[i])
		}
		sh.blanks, sh.blankOf = kept, make([]int32, len(kept))
	}
	if len(sh.details) > 0 || len(sh.blanks) > 0 || sh.linkAt != nil || sh.links != nil {
		g.Details = sh
	}
	blocks := g.Regions(sh.declared)
	if g.Cut == warn.TextLimit {
		// The reading of the rows stopped at the text limit, or the tables
		// did: what they left of it, less than the next row takes, is for
		// no block after them, of this sheet or a later one.
		sh.room.Exhaust()
	}
	// A comment or a drop-down list on a cell of a table follows that
	// table; what floats over the sheet stays at the cell it is anchored
	// to, as it is not in the cell. The notes follow the tables of the
	// cells that show something, as without Options.Cells: a table of
	// cells that show nothing is added at its place and moves nothing
	// else.
	tables := len(blocks)
	sh.emptyTables = tables - g.Shown
	blocks = append(blocks, sh.comments()...)
	blocks = append(blocks, sh.choices()...)
	grid.Follow(blocks[:g.Shown], blocks[tables:])
	blocks = append(blocks, sh.floating...)
	sh.floating = nil
	// The page headers before the cells, the footers after them, in one
	// array made for them all.
	headers := sh.pageBlocks(gofastcore.KindHeader)
	footers := sh.pageBlocks(gofastcore.KindFooter)
	out := make([]gofastcore.Block, 0, len(headers)+len(blocks)+len(footers))
	out = grid.Arrange(append(out, headers...), blocks)
	// The tables the text limit fell in, in the order of their blocks.
	for i := range blocks {
		if n := blocks[i].Cut; n > 0 {
			sh.tableCuts.Cut(n)
		}
		if n := blocks[i].Open; n > 0 {
			sh.tableCuts.Open(n)
		}
	}
	sh.part.Blocks = append(out, footers...)
	// The tables hold the text now.
	g.Cells, sh.details, sh.raw, sh.out = nil, nil, nil, nil
	sh.blanks, sh.blankOf = nil, nil
	sh.reads, sh.readMarks = nil, nil
}

// firstRecords says of each of cells, in the order their records were
// read, whether it is the first record of its place.
func firstRecords(cells []grid.Cell) []bool {
	idx := make([]int32, len(cells))
	for i := range idx {
		idx[i] = int32(i)
	}
	at := func(i int32) pos { return pos{cells[i].Row, cells[i].Col} }
	slices.SortStableFunc(idx, func(a, b int32) int {
		if pa, pb := at(a), at(b); pa != pb {
			if before(pa, pb) {
				return -1
			}
			return 1
		}
		return 0
	})
	first := make([]bool, len(cells))
	for k, i := range idx {
		first[i] = k == 0 || at(idx[k-1]) != at(i)
	}
	return first
}

// emptiesTwice counts the records of cells that show nothing that are
// left out because another record writes the same cell: one with text
// (in sh.g.Cells, in reading order, each place once), or one that shows
// nothing read before it.
func (sh *sheet) emptiesTwice() int {
	if len(sh.empties) == 0 {
		return 0
	}
	slices.SortStableFunc(sh.empties, func(a, b pos) int {
		switch {
		case a == b:
			return 0
		case before(a, b):
			return -1
		}
		return 1
	})
	n, j, cells := 0, 0, sh.g.Cells
	for i, at := range sh.empties {
		if i > 0 && sh.empties[i-1] == at {
			n++
			continue
		}
		for j < len(cells) && before(pos{cells[j].Row, cells[j].Col}, at) {
			j++
		}
		if j < len(cells) && cells[j].Row == at.row && cells[j].Col == at.col {
			n++
		}
	}
	sh.empties = nil
	return n
}

// finish completes the part: what limits cut it short, what it lacks,
// what was found while its cells were read, and which of its text is
// hidden.
func (sh *sheet) finish() {
	part := &sh.part
	if sh.cutOff && !sh.notSheet {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, "the sheet is cut off: its records break off before their end")
	}
	if sh.budget {
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, gofastcore.DecodeLimitMessage("pictures from there on are named and not read"))
	}
	if sh.g.Cut != "" {
		tail := "the sheet is cut off there"
		if sh.g.Cut == warn.TextLimit {
			tail = sh.tableCuts.Message(tail)
		}
		part.Warn(gofastcore.SeverityError, gofastcore.WarnLimitExceeded, sh.g.Cut+"; "+tail)
	}
	// What cleaning counted in names and values is said with the text's.
	sh.cleaned.Add(sh.lost.TakeCleaned())
	if sh.lost.Say(part) {
		sh.capped = true
	}
	// Whether the sheet has text is a fact about what it shows, the same
	// with or without Options.Cells: the tables of cells that show
	// nothing, which the option adds, are not text.
	text, hasImage := 0, sh.sawImage
	for i := range part.Blocks {
		if part.Blocks[i].Kind == gofastcore.KindImage {
			hasImage = true
		} else if !unit.OfPicture(&part.Blocks[i]) {
			text++ // what a picture says stands for the picture (sawImage)
		}
	}
	hasText := text > sh.emptyTables
	if !hasText && !part.Has(gofastcore.WarnPartFailed) {
		if hasImage {
			part.Warn(gofastcore.SeverityWarning, gofastcore.WarnPartImageOnly, "")
		} else {
			part.Warn(gofastcore.SeverityInfo, gofastcore.WarnPartNoText, "")
		}
	}
	if sh.g.Split > 0 {
		part.Warn(gofastcore.SeverityInfo, gofastcore.WarnTableRegionSplit, strconv.Itoa(sh.g.Split)+" areas too thinly filled to be tables were written a row at a time")
	}
	warn.Cleaned(part.Warn, sh.cleaned, "")
	if sh.unmapped > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, warn.Unmapped(sh.unmapped))
	}
	if sh.c.undecoded > 0 {
		part.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextUnmappedGlyphs, undecodedMessage(sh.c.undecoded, cmp.Or(sh.b.cpNamed, sh.b.cp)))
	}
	part.Finish()
}
