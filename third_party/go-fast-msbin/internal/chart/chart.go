// Package chart turns the data of a chart into blocks, as go-fast-ooxml
// does: the names of its series, its categories and its values, given as
// a table, with the chart's title as a caption before it and its type and
// the titles of its axes as attributes (gofastcore.RoleChart).
//
// The data is what the caller gives: the workbook reader gives the cells
// a series names, as the sheet shows them, and what the chart itself
// keeps from when it was last drawn where a series names none.
package chart

import (
	"slices"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Limits on what a chart may make the reader hold. The text the chart
// becomes is bounded by the document's text budget; these bound the work
// done before it is charged.
const (
	MaxSeries = warn.MaxChartSeries
	MaxPoints = warn.MaxChartPoints // points of one series
	MaxTitle  = warn.MaxChartTitle  // bytes of a title, of a series' name
	// The points of all the series of a chart, and the cells of all its
	// tables: what is held before any of it is charged to the budget.
	maxTotal = warn.MaxChartTotal
)

// Chart is what a chart says.
type Chart struct {
	// Kinds are the types of the chart's plots, lowercase as an .xlsx
	// file names them ("bar", "line", "pie"), in order, each once.
	Kinds []string
	// Title is the chart's title as shown; AxisX and AxisY are the titles
	// of its horizontal and vertical axes.
	Title, AxisX, AxisY string
	// Series are the chart's series, in order.
	Series []Series
	// Cut: points were left out of the data, or rows of its tables
	// (Blocks), at the bound on them (warn.MaxChartTotal).
	Cut bool
}

// Series is one series of a chart: its name, its categories and its
// values, as shown.
type Series struct {
	Name string
	// Cats are the categories, in levels: one for most charts, several
	// where the categories are taken from several columns (or rows) of
	// cells, the outermost level first. Each level has a label for each
	// point, empty where the cell is.
	Cats [][]string
	// Vals are the sets of values: one for most kinds; a bubble chart's
	// sizes are a second.
	Vals   [][]string
	Hidden bool
	// CatRef and ValRefs are the cells the categories and each set of
	// values are taken from, as a formula writes them, with their sheet
	// ("Sheet1!$B$2:$B$9"); "" where the chart does not say.
	CatRef  string
	ValRefs []string
}

// Kind adds a type of plot to the chart, once.
func (c *Chart) Kind(k string) {
	for _, have := range c.Kinds {
		if have == k {
			return
		}
	}
	c.Kinds = append(c.Kinds, k)
}

// Table is a table of a chart's data: a header row with the names of the
// series, a column of categories for each of their levels, the outermost
// first, and a column of values for each series, as go-fast-ooxml gives
// it.
type Table struct {
	Rows [][]string
	// Refs are the cells each column is taken from (Series.CatRef,
	// ValRefs), "" where none is known: Table.ColLocs.
	Refs []string
	// Filtered: the file declares the series filtered out of the chart.
	Filtered bool
}

func sameCats(a, b [][]string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !slices.Equal(a[i], b[i]) {
			return false
		}
	}
	return true
}

// tables groups the series by their categories: series that share them
// share a table. Series filtered out of the chart go to tables of their
// own, after the others.
func tables(list []Series, cut *bool) []Table {
	var out []Table
	for _, hidden := range []bool{false, true} {
		done := make([]bool, len(list))
		for i := range list {
			if done[i] || list[i].Hidden != hidden {
				continue
			}
			group := []*Series{&list[i]}
			for j := i + 1; j < len(list); j++ {
				if !done[j] && list[j].Hidden == hidden && sameCats(list[j].Cats, list[i].Cats) {
					group = append(group, &list[j])
					done[j] = true
				}
			}
			out = append(out, table(group, hidden, cut))
		}
	}
	return out
}

func table(group []*Series, hidden bool, cut *bool) Table {
	cats := group[0].Cats
	levels := len(cats)
	n := 0
	for _, level := range cats {
		n = max(n, len(level))
	}
	cols := levels
	for _, s := range group {
		for k := range s.Vals {
			n = max(n, len(s.Vals[k]))
			cols++
		}
	}
	if cols > 0 && (n+1)*cols > maxTotal {
		n, *cut = maxTotal/cols-1, true
	}
	rows := make([][]string, 0, n+1)
	head := make([]string, cols)
	c := levels
	for _, s := range group {
		for range s.Vals {
			head[c] = s.Name
			c++
		}
	}
	rows = append(rows, head)
	for i := 0; i < n; i++ {
		row := make([]string, cols)
		for l, level := range cats {
			if i < len(level) {
				row[l] = level[i]
			}
		}
		c := levels
		for _, s := range group {
			for k := range s.Vals {
				if v := s.Vals[k]; i < len(v) {
					row[c] = v[i]
				}
				c++
			}
		}
		rows = append(rows, row)
	}
	refs := make([]string, cols)
	for l := 0; l < levels; l++ {
		refs[l] = group[0].CatRef
	}
	c = levels
	for _, s := range group {
		for k := range s.Vals {
			if k < len(s.ValRefs) {
				refs[c] = s.ValRefs[k]
			}
			c++
		}
	}
	return Table{Rows: rows, Refs: refs, Filtered: hidden}
}

// Blocks returns the chart as blocks: a caption with its title, if it has
// one, and a table block for each of its tables, with name (the name the
// source gives the chart, if any), the chart's type and its axes' titles.
// What they hold is taken from budget: the caption and each table are
// blocks, each row takes gofastcore.RowCost, each cell
// gofastcore.CellCost, and the text its bytes. A
// table there is no room for in full keeps the rows that fit; cut reports
// that the budget ran out. taken is what the blocks given take. A table
// over the bound on its cells is cut there, and Cut set.
func (c *Chart) Blocks(budget *gofastcore.TextBudget, name string) (blocks []gofastcore.Block, taken int64, cut bool) {
	list := tables(c.Series, &c.Cut)
	if c.Title != "" {
		n := gofastcore.BlockCost + len(c.Title)
		if !budget.Take(n) {
			return nil, taken, true
		}
		taken += int64(n)
		blocks = append(blocks, gofastcore.Block{Kind: gofastcore.KindCaption, Text: c.Title})
	}
	attrs := map[string]string{gofastcore.AttrRole: gofastcore.RoleChart}
	if len(c.Kinds) > 0 {
		attrs[gofastcore.AttrChart] = strings.Join(c.Kinds, " ")
	}
	if c.AxisX != "" {
		attrs[gofastcore.AttrAxisX] = c.AxisX
	}
	if c.AxisY != "" {
		attrs[gofastcore.AttrAxisY] = c.AxisY
	}
	if name != "" {
		attrs[gofastcore.AttrName] = name
	}
	// The attributes are text the file decides, given with every table.
	said := 0
	for _, v := range attrs {
		said += len(v)
	}
	for k := range list {
		t := &list[k]
		cols := 0
		if len(t.Rows) > 0 {
			cols = len(t.Rows[0])
		}
		if cols == 0 {
			continue
		}
		// The cells each column is taken from, cells of the workbook the
		// chart is in (Table.ColLocs).
		var locs []gofastcore.Location
		places := 0
		for i, ref := range t.Refs {
			if ref == "" {
				continue
			}
			if locs == nil {
				locs = make([]gofastcore.Location, len(t.Refs))
			}
			locs[i] = gofastcore.Location{Range: ref}
			places += len(ref)
		}
		// The block with its attributes and where its columns are from, then
		// row by row: the table keeps the rows there is room for, and a row
		// that is not given takes nothing from what those before it hold.
		// Nothing follows it then: the budget is spent.
		head, rows := gofastcore.BlockCost+said+places, t.Rows
		fits := budget.Take(head)
		taken += int64(head)
		for i, row := range t.Rows {
			n := gofastcore.RowCost + gofastcore.CellCost*cols
			for _, cell := range row {
				n += len(cell)
			}
			if fits = fits && budget.Take(n); !fits {
				rows = rows[:i]
				break
			}
			taken += int64(n)
		}
		if len(rows) == 0 {
			return blocks, taken - int64(head), true
		}
		b := gofastcore.Block{Kind: gofastcore.KindTable, Table: &gofastcore.Table{Rows: rows, HeaderRows: 1, ColLocs: locs}, Attrs: make(map[string]string, len(attrs))}
		for key, v := range attrs {
			b.Attrs[key] = v
		}
		if t.Filtered {
			b.Display = gofastcore.DisplayHidden
		}
		blocks = append(blocks, b)
		if !fits {
			return blocks, taken, true
		}
	}
	return blocks, taken, false
}
