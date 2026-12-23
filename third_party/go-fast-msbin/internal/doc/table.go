package doc

import (
	"slices"
	"sort"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// A table is rows of cells, each cell a run of paragraphs ended by a cell
// mark, each row ended by a paragraph that is only a mark and carries the
// row's definition: where its cells' edges are and which cells are
// merged ([MS-DOC] 2.9.320, TDefTableOperand).

// tableRow is one row as it was read.
type tableRow struct {
	cells  []string
	hidden []gofastcore.Display // of its first cells, what the file declares of any of their text
	edges  []int16              // the positions of the cells' edges, one more than cells
	flags  []uint16             // of each cell: merged with the one before, or with the one above
	header bool
	gone   bool // the row is hidden: the mark that ends it is hidden text
	// Its characters, the mark that ends it included: chars of them
	// from the character from, where chars is not zero. Its Location is
	// made of them when the table is (rowLocs): a row that waits for its
	// table holds two numbers, not a Location.
	from, chars int64
}

// Flags of a cell's definition.
const (
	tcFirstMerged = 0x0001 // the first of cells merged along the row
	tcMerged      = 0x0002 // merged into the cell before it
	tcVertMerge   = 0x0020 // one of cells merged down the column
	tcVertRestart = 0x0040 // the first of them
)

// tableBuilder gathers the rows of a table.
type tableBuilder struct {
	rows  []tableRow
	cur   []string // the cells of the row being read
	curD  []gofastcore.Display
	cell_ []byte             // the text of the cell being read
	cellD gofastcore.Display // what the file declares of any of that text
	any   bool               // the cell being read has text
	join  string             // what parts the next text from what the cell holds
	n     int                // cells in all
	// The characters the table and the row being read cover (character
	// positions, from the first of their first paragraph to the end of
	// the mark that ends their last), when placed is set.
	from, to, rowFrom int64
	placed, rowPlaced bool
	charsCut          bool // charsLoc cut the location of a row
	// The table is a block, and each of its cells takes room, filled or
	// not; their text is taken paragraph by paragraph. The room is taken
	// row by row as the rows are read (a table read whole has taken
	// BlockCost, RowCost for each row and CellCost for each cell of its
	// grid). edges is the
	// positions at which a cell of a row kept has an edge, in order, and
	// wide the cells of the widest row kept that has no definition: the
	// columns of the grid so far. cut says the text limit was reached in
	// the table: the row being read then is left out, whole, and the
	// table is given with the rows before it. keptTo is where the
	// characters of the last row kept end.
	fit    warn.RowFit
	edges  []int16
	wide   int
	cut    bool
	keptTo int64
	// What cleaning counted in the text of the row being read and the
	// formats not known of its labels' numbers (count), of the rows kept
	// that have any, and of the rows the text limit left out: they are
	// counted as the text is read, and leftOut gives those to take back.
	curCounts rowCounts
	read      []rowCounts
	left      rowCounts
}

// rowCounts is what was counted in the text of a row.
type rowCounts struct {
	row     int // the row, of the rows kept
	cleaned clean.Counts
	unknown []string
}

// count adds what was counted in a paragraph of the row being read.
func (t *tableBuilder) count(n clean.Counts, unknown []string) {
	t.curCounts.cleaned.Add(n)
	t.curCounts.unknown = append(t.curCounts.unknown, unknown...)
}

// leftOut returns what was counted in the rows the table is given
// without: those the text limit was reached in or with, and those past
// the first rows of the rows kept.
func (t *tableBuilder) leftOut(rows int) rowCounts {
	for i := len(t.read) - 1; i >= 0 && t.read[i].row >= rows; i-- {
		t.left.cleaned.Add(t.read[i].cleaned)
		t.left.unknown = append(t.left.unknown, t.read[i].unknown...)
	}
	return t.left
}

// place widens the table's characters and its row's to [from, to).
func (t *tableBuilder) place(from, to int64) {
	if !t.placed {
		t.from, t.placed = from, true
	}
	t.to = max(t.to, to)
	if !t.rowPlaced {
		t.rowFrom, t.rowPlaced = from, true
	}
}

// text adds a paragraph's text to the cell being read, with what the
// file declares of any of it. A cell is text without parts, so it
// carries a reason as a whole when any of its text does.
func (t *tableBuilder) text(s string, ok bool, display gofastcore.Display) {
	if !ok || s == "" {
		return
	}
	t.cellD |= display
	if t.any {
		if t.join == "" {
			t.join = "\n"
		}
		t.cell_ = append(t.cell_, t.join...)
	}
	t.cell_ = append(t.cell_, s...)
	t.any, t.join = true, ""
}

// cell ends the cell being read.
func (t *tableBuilder) cell() {
	t.cur = append(t.cur, string(t.cell_))
	if t.cellD != 0 {
		// Kept for the rows that declare something only: most do not.
		for len(t.curD) < len(t.cur)-1 {
			t.curD = append(t.curD, 0)
		}
		t.curD = append(t.curD, t.cellD)
	}
	t.cell_, t.any, t.join, t.cellD = t.cell_[:0], false, "", 0
	t.n++
}

// row ends the row being read, with its definition. hidden says the row
// is hidden as a whole: the mark that ends it is hidden text, which is
// how a file hides a row ([ECMA-376] 17.4.20 says it of the later form).
// The row takes its room from room; full says the document's text
// already ended in the row. It reports whether the row is kept: where
// the text limit was reached in it, or with it, it is left out.
func (t *tableBuilder) row(room *gofastcore.TextBudget, full bool, def []byte, header, hidden bool) bool {
	if t.any {
		t.cell() // text after the last cell mark: a cell of its own
	}
	r := tableRow{cells: t.cur, hidden: t.curD, header: header, gone: hidden}
	if t.rowPlaced {
		r.from, r.chars = t.rowFrom, max(t.to-t.rowFrom, 1)
		_, cut := charsLoc(r.from, r.chars)
		t.charsCut = t.charsCut || cut
	}
	t.rowPlaced = false
	t.cur, t.curD = nil, nil
	// The definition: a length, the number of cells, the positions of
	// their edges, and twenty bytes for each cell, which begin with its
	// flags.
	if len(def) >= 3 {
		n := int(def[2])
		if b := def[3:]; len(b) >= 2*(n+1) {
			r.edges = make([]int16, n+1)
			for i := range r.edges {
				r.edges[i] = int16(le.Uint16(b[2*i:]))
			}
			r.flags = cellFlags(def)
		}
	}
	// The columns of the table: every position at which some cell of
	// some row has an edge. A row with no definition, or one that does
	// not fit its cells, has its cells in the first columns.
	if len(r.edges) != len(r.cells)+1 {
		r.edges, r.flags = nil, nil
		t.wide = max(t.wide, len(r.cells))
	}
	for _, e := range r.edges {
		if i, found := slices.BinarySearch(t.edges, e); !found {
			t.edges = slices.Insert(t.edges, i, e)
		}
	}
	counts := t.curCounts
	counts.row = len(t.rows)
	t.curCounts = rowCounts{}
	t.fit.Budget = room
	if t.cut || full || room.Spent() || !t.fit.Add(t.cols(), len(r.cells)) {
		t.cut = true
		t.left.cleaned.Add(counts.cleaned)
		t.left.unknown = append(t.left.unknown, counts.unknown...)
		return false
	}
	t.rows = append(t.rows, r)
	if counts.cleaned != (clean.Counts{}) || len(counts.unknown) > 0 {
		t.read = append(t.read, counts)
	}
	t.keptTo = t.to
	return true
}

// cols is the columns of the table's grid, as far as its rows are read.
func (t *tableBuilder) cols() int {
	return max(len(t.edges)-1, 1, t.wide)
}

// cellFlags returns the flags of the cells of a row's definition, or
// nil where it has none.
func cellFlags(def []byte) []uint16 {
	if len(def) < 3 {
		return nil
	}
	n := int(def[2])
	b := def[3:]
	if len(b) < 2*(n+1) {
		return nil
	}
	b = b[2*(n+1):]
	flags := make([]uint16, n)
	for i := 0; i < n && 20*i+2 <= len(b); i++ {
		flags[i] = le.Uint16(b[20*i:])
	}
	return flags
}

// block makes the table's block. ok is false for a table with no text.
func (t *tableBuilder) block(r *reader) (gofastcore.Block, bool) {
	if len(t.cur) > 0 || t.any {
		t.row(r.room, r.cut, nil, false, false) // a row the table breaks off in
	}
	r.cut = r.cut || t.cut
	if len(t.rows) == 0 {
		r.rowsNotGiven(t, 0)
		return gofastcore.Block{}, false
	}
	// The columns of the table (row).
	edges, cols := t.edges, t.cols()
	col := func(e int16) int {
		return sort.Search(len(edges), func(i int) bool { return edges[i] >= e })
	}
	rows := len(t.rows)
	if cells := int64(rows) * int64(cols); cells > warn.MaxTableCells {
		r.lost.Add(warn.CapTableCells, 1)
		rows = max(warn.MaxTableCells/cols, 1)
		if !t.cut {
			// The rows left out are no rows and have no cells to take
			// room.
			r.room.Return(int64(len(t.rows)-rows) * (gofastcore.RowCost + gofastcore.CellCost*int64(cols)))
		}
	}
	r.rowsNotGiven(t, rows)
	tbl := &gofastcore.Table{Rows: make([][]string, rows)}
	flat := make([]string, rows*cols)
	any := false
	// The cell that a cell merged down the column continues, by column.
	above := make([]int, cols) // the index into merges plus one, or 0
	type span struct {
		row, col, rows, cols int
		under                []string // the text of the cells merged into it from below
	}
	var merges []span
	// What is declared of a cell's text: where the cell's entry is in
	// tbl.Display plus one, by its place in the table.
	var marked map[int]int
	var declared gofastcore.Display
	mark := func(row, col int, d gofastcore.Display) {
		if d == 0 || t.rows[row].gone {
			return // nothing to say, or the whole row says it
		}
		at := row*cols + col
		if marked == nil {
			marked = map[int]int{}
		}
		if marked[at] == 0 {
			tbl.Display = append(tbl.Display, gofastcore.DisplayCells{Row: row, Col: col, RowSpan: 1, ColSpan: 1})
			marked[at] = len(tbl.Display)
		}
		tbl.Display[marked[at]-1].Display |= d
		declared |= d
	}
	header := true
	var joined strings.Builder
	for i := 0; i < rows; i++ {
		row := &t.rows[i]
		tbl.Rows[i] = flat[i*cols : (i+1)*cols : (i+1)*cols]
		if header && row.header {
			tbl.HeaderRows = i + 1
		} else {
			header = false
		}
		last := -1 // the merge of the cell before, for cells merged along the row
		// The text of the cells merged into that cell, after its own: it
		// is put in the cell once, when the cells merged into it end.
		joined.Reset()
		join := func() {
			if joined.Len() > 0 {
				tbl.Rows[merges[last].row][merges[last].col] = joined.String()
				joined.Reset()
			}
		}
		for k, text := range row.cells {
			c, width := k, 1
			if row.edges != nil {
				c = col(row.edges[k])
				width = max(col(row.edges[k+1])-c, 1)
			}
			if c >= cols {
				continue
			}
			width = min(width, cols-c)
			var flags uint16
			if k < len(row.flags) {
				flags = row.flags[k]
			}
			var hid gofastcore.Display
			if k < len(row.hidden) && text != "" {
				hid = row.hidden[k]
			}
			switch {
			case flags&tcMerged != 0 && last >= 0:
				// Merged into the cell before it: that cell is wider.
				merges[last].cols += width
				if text != "" {
					if joined.Len() == 0 {
						joined.WriteString(tbl.Rows[merges[last].row][merges[last].col])
					}
					joined.WriteByte('\n')
					joined.WriteString(text)
					mark(merges[last].row, merges[last].col, hid)
				}
				for j := c; j < c+width; j++ {
					above[j] = 0
				}
				continue
			case flags&tcVertMerge != 0 && flags&tcVertRestart == 0 && above[c] > 0:
				// Merged into the cell above it: that cell is taller.
				m := &merges[above[c]-1]
				if m.row+m.rows == i {
					m.rows++
				}
				// What the cell holds is not shown under the merge, and
				// is kept: it joins the text of the merge's first cell.
				if text != "" {
					m.under = append(m.under, text)
					mark(m.row, m.col, hid)
					any = true
				}
				continue
			}
			join()
			tbl.Rows[i][c] = text
			mark(i, c, hid)
			any = any || text != ""
			last = -1
			for j := c; j < c+width; j++ {
				above[j] = 0
			}
			if width > 1 || flags&(tcFirstMerged|tcVertRestart) != 0 {
				merges = append(merges, span{row: i, col: c, rows: 1, cols: width})
				last = len(merges) - 1
				if flags&tcVertRestart != 0 {
					above[c] = len(merges)
				}
			}
		}
		join()
	}
	if !any {
		return gofastcore.Block{}, false
	}
	declared = t.hideRows(tbl, declared)
	for _, m := range merges {
		if len(m.under) > 0 {
			top := &tbl.Rows[m.row][m.col]
			if *top != "" {
				*top += "\n"
			}
			*top += strings.Join(m.under, "\n")
		}
		if m.rows > 1 || m.cols > 1 {
			tbl.Merges = append(tbl.Merges, gofastcore.Merge{Row: m.row, Col: m.col, RowSpan: m.rows, ColSpan: m.cols})
		}
	}
	b := gofastcore.Block{Kind: gofastcore.KindTable, Table: tbl, Display: declared}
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

// keep adds to counts what cleaning counted in the rows given of the
// table tbl, if anything.
func (t *tableBuilder) keep(counts []textCount, tbl *gofastcore.Table) []textCount {
	var n clean.Counts
	for i := range t.read {
		if t.read[i].row < len(tbl.Rows) {
			n.Add(t.read[i].cleaned)
		}
	}
	if n == (clean.Counts{}) {
		return counts
	}
	return append(counts, textCount{table: tbl, n: n})
}

// rowsNotGiven takes back what was counted in the rows of a table that
// it is given without, where it has the first rows of those it kept.
func (r *reader) rowsNotGiven(t *tableBuilder, rows int) {
	left := t.leftOut(rows)
	r.cleaned = warn.Less(r.cleaned, left.cleaned)
	r.unknownNotGiven(left.unknown)
}

// end is where the table's characters end: those of a table that is cut,
// with its last row kept, which are the characters read into it.
func (t *tableBuilder) end() int64 {
	if t.cut {
		return t.keptTo
	}
	return t.to
}

// tableCuts names the tables of blocks that the text limit was reached
// in (cut), in the order of their blocks, each with the rows it keeps,
// for the limit.exceeded warning of their part.
func tableCuts(blocks []gofastcore.Block, cut []*gofastcore.Table) (cuts warn.TableCuts) {
	for i := range blocks {
		if t := blocks[i].Table; t != nil && slices.Contains(cut, t) {
			cuts.Cut(len(t.Rows))
		}
	}
	return cuts
}

// rowLocs gives the table the locations of its rows, where any has one.
func (t *tableBuilder) rowLocs(tbl *gofastcore.Table) {
	for i := range tbl.Rows {
		if t.rows[i].chars != 0 {
			tbl.RowLocs = make([]gofastcore.Location, len(tbl.Rows))
			for j := range tbl.RowLocs {
				if row := &t.rows[j]; row.chars != 0 {
					tbl.RowLocs[j], _ = charsLoc(row.from, row.chars)
				}
			}
			break
		}
	}
}

// hideRows declares the hidden rows of a table: each a region of the
// whole row, or, where every row is hidden, the table as a whole, which
// then needs no region. It returns what the block declares.
func (t *tableBuilder) hideRows(tbl *gofastcore.Table, declared gofastcore.Display) gofastcore.Display {
	gone := 0
	for i := range tbl.Rows {
		if t.rows[i].gone {
			gone++
		}
	}
	switch {
	case gone == 0:
		return declared
	case gone == len(tbl.Rows):
		tbl.Display = nil
		return gofastcore.DisplayHidden
	}
	for i := range tbl.Rows {
		if t.rows[i].gone {
			tbl.Display = append(tbl.Display, gofastcore.DisplayCells{Row: i, Col: 0, RowSpan: 1, ColSpan: len(tbl.Rows[i]), Display: gofastcore.DisplayHidden})
		}
	}
	return declared | gofastcore.DisplayHidden
}
