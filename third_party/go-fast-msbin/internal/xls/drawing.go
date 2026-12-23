package xls

import (
	"fmt"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"strconv"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// What floats over a sheet: text boxes and other shapes with text,
// pictures, charts. Each is a shape of the sheet's drawing; its records
// are an MsoDrawing record with the shape (its properties and the cell
// it is anchored to), an Obj record that says what kind of object it is,
// and then its text (TxO) or its chart (a substream of its own).

// shape is the shape whose records are being read.
type shape struct {
	row, col int32 // the cell it is anchored to
	props    officeart.Props
	kind     uint16 // of its Obj record
	id       uint16
	shown    bool // its picture has been given
	inHidden bool // it is in a hidden group
}

// hidden reports whether the shape is hidden: by its own properties, or
// as one of the shapes of a hidden group.
func (s *shape) hidden() bool { return s.inHidden || s.props.Hidden() }

// artGroup is a group of shapes of the sheet's drawing that is being
// read: where it ends in the drawing, and whether it, or a group it is
// in, is hidden. The first shape of a group is the group's own.
type artGroup struct {
	end    int64
	hidden bool
	own    bool // its own shape is the next
}

// The kinds of object an Obj record names ([MS-XLS] 2.5.143).
const (
	objChart   = 0x05
	objPicture = 0x08
	objNote    = 0x19
)

// drawing reads an MsoDrawing record: a piece of the sheet's drawing,
// which holds one shape, or the group around the shapes and its first.
// The drawing is one run of records cut into such pieces, so a group
// begun in one piece holds the shapes of the pieces that follow, up to
// where it says it ends: a hidden group hides them.
func (sh *sheet) drawing(b []byte) {
	base := sh.artAt
	sh.artAt += int64(len(b))
	var walk func(b []byte, at int64, depth int)
	walk = func(b []byte, at int64, depth int) {
		for len(b) >= 8 {
			r, rest, ok := officeart.Next(b)
			if !ok {
				return
			}
			for n := len(sh.artGroups); n > 0 && at >= sh.artGroups[n-1].end; n = len(sh.artGroups) {
				sh.artGroups = sh.artGroups[:n-1]
			}
			top := func() *artGroup {
				if n := len(sh.artGroups); n > 0 {
					return &sh.artGroups[n-1]
				}
				return nil
			}
			switch r.Type {
			case officeart.SpgrContainer:
				if len(sh.artGroups) < officeart.MaxDepth {
					g := top()
					sh.artGroups = append(sh.artGroups, artGroup{
						end:    at + 8 + int64(le.Uint32(b[4:])),
						hidden: g != nil && g.hidden,
						own:    true,
					})
				}
			case officeart.Sp:
				// A shape begins: what the one before said is not its.
				sh.shape.props.Reset()
				sh.shape.shown = false
				sh.shape.inHidden, sh.shapeOwn = false, false
				if g := top(); g != nil {
					sh.shape.inHidden, sh.shapeOwn = g.hidden, g.own
					g.own = false
				}
			case officeart.OPT, officeart.SecondaryOPT, officeart.TertiaryOPT:
				sh.shape.props.ReadProps(r.Inst, r.Body)
				if g := top(); g != nil && sh.shapeOwn && sh.shape.props.Hidden() {
					g.hidden = true
				}
			case officeart.ClientAnchor:
				// Where the shape is on the sheet: flags, then the column and
				// row of its top left corner, each with an offset into the
				// cell ([MS-XLS] 2.5.193).
				if len(r.Body) >= 8 {
					sh.shape.col = min(int32(le.Uint16(r.Body[2:])), grid.MaxCols-1)
					sh.shape.row = int32(le.Uint16(r.Body[6:]))
				}
			}
			if r.Container() && depth < officeart.MaxDepth {
				walk(r.Body, at+8, depth+1)
			} else if r.Type == officeart.SpgrContainer {
				sh.lost.Add(warn.CapGroupDepth, 1) // nested deeper than is followed
			}
			at += 8 + int64(len(r.Body))
			b = rest
		}
	}
	walk(b, base, 0)
}

// object reads an Obj record: the kind of the object and its number.
func (sh *sheet) object(b []byte) {
	if len(b) < 8 || le.Uint16(b) != 0x0015 {
		return
	}
	sh.shape.kind, sh.shape.id = le.Uint16(b[4:]), le.Uint16(b[6:])
	sh.objNote, sh.objID = sh.shape.kind == objNote, sh.shape.id
	if sh.shape.kind == objNote {
		return
	}
	flags := pictFlags(b)
	if flags&pioCtl != 0 {
		// An ActiveX control: active content, as go-fast-ooxml and
		// go-fast-rtf count one. Its state is in its storage, handed on
		// as an embedded object, or in the Ctls stream, handed on whole.
		sh.controls++
	}
	object := ""
	if id, ok := storageOf(b); ok && flags&pioPrstm == 0 {
		// An embedded object: its storage stands at the shape's cell. A
		// control whose state is in the Ctls stream names a place in
		// that stream, not a storage.
		object = fmt.Sprintf("MBD%08X", id)
		sh.b.placeObject(object, ObjectPlace{Part: sh.index + 1, Row: sh.shape.row, Col: sh.shape.col})
	}
	if sh.shape.props.Linked() {
		// A picture linked to a file outside the workbook: counted, and
		// nothing is fetched.
		sh.external++
	}
	sh.picture(object, flags&pioIcon != 0)
	sh.wordArt()
}

// object5 reads an Obj record of Excel 5 or 95, which holds the object
// itself: its kind, its number and the cell its top left corner is in
// ([MS-XLS] of that version: a count, the kind, the number, flags, and
// the anchor).
func (sh *sheet) object5(b []byte) {
	if len(b) < 18 {
		return
	}
	sh.shape.props.Reset()
	sh.shape.kind, sh.shape.id = le.Uint16(b[4:]), le.Uint16(b[6:])
	sh.shape.col = min(int32(le.Uint16(b[10:])), grid.MaxCols-1)
	sh.shape.row = int32(le.Uint16(b[14:]))
	sh.objNote = false
	// A text box: its text is in the record itself, in a layout of that
	// version, and is not read.
	if sh.shape.kind == objText5 {
		sh.unread[unit.UnreadTextBoxes5]++
	}
}

// objText5 is the kind of an object of Excel 5 or 95 that is a text box.
const objText5 = 6

// place adds a block at the cell the current shape is anchored to. It
// reports false where there is no room for it.
func (sh *sheet) place(b gofastcore.Block, cost int) bool {
	if sh.shapesFull {
		return false
	}
	if !sh.room.Take(cost) {
		sh.shapesFull = true
		if sh.g.Cut == "" {
			sh.g.Cut = warn.TextLimit
		}
		return false
	}
	if sh.shape.hidden() {
		b.Display = gofastcore.DisplayHidden
	}
	b.Loc.Range = grid.CellName(sh.shape.row, sh.shape.col)
	sh.floating = append(sh.floating, grid.Placed{Row: sh.shape.row, Col: sh.shape.col, Block: b})
	return true
}

// picture adds the picture the current shape shows, if it shows one, or,
// where pictures are not asked for, the note of its alternative text, if
// it has one; and the note of the text it draws, if it is a drawing of
// Windows. object is the name of the storage of the embedded object that the
// shape is, "" for none, and icon says that it is shown as an icon.
func (sh *sheet) picture(object string, icon bool) {
	n, ok := sh.shape.props.Value(officeart.PropBlip)
	if !ok || n == 0 || sh.shape.shown {
		return
	}
	sh.shape.shown = true
	mode := gofastcore.ImagesMeta
	if sh.b.opts != nil {
		mode = sh.b.opts.Images
	}
	alt, counts := clean.StringCounts([]byte(sh.shape.props.String(officeart.PropDescription)), clean.Prose)
	if alt == "" {
		sh.cleaned.Add(counts) // nothing is left of it: no block gives it
	}
	if mode == gofastcore.ImagesNone {
		// No image block: the picture's alternative text, text its
		// author wrote, is kept as a note at the picture's cell, named
		// as the format names it (wzDescription).
		sh.sawImage = true
		if alt != "" {
			if !sh.place(unit.AltNote(alt), unit.AltCost(alt)) {
				return
			}
			sh.cleaned.Add(counts)
		}
	}
	var blip officeart.Rec
	if int64(n) <= int64(len(sh.b.pictures)) {
		blip = sh.b.pictures[n-1].Blip
	}
	if mode == gofastcore.ImagesNone && (sh.shapesFull || !officeart.IsDrawing(blip)) {
		return
	}
	pic, err := sh.b.pics.Read(sh.ctx, "image"+strconv.Itoa(int(n)), "", blip, nil, mode)
	if err != nil {
		sh.budget = true
	}
	b := gofastcore.Block{Kind: gofastcore.KindImage, Text: alt}
	if mode != gofastcore.ImagesNone {
		img := pic.Image
		// A picture with a hyperlink of its own is a link.
		if unit.ImageHref(sh.b.opts) {
			img.Href = sh.lost.Address(sh.shape.props.Hyperlink())
		}
		b.Image = &img
	}
	text, drawn := sh.b.pics.Place(pic, &b, officeart.Cropped(&sh.shape.props).Cut(), 0, &sh.drawn)
	if mode != gofastcore.ImagesNone {
		if object != "" && sh.b.cfg.ObjectChild != nil {
			// The picture of an embedded object names the object's document.
			if n := sh.b.cfg.ObjectChild(object); n > 0 {
				b.Attrs = map[string]string{gofastcore.AttrChild: strconv.Itoa(n)}
			}
		}
		if !sh.place(b, gofastcore.BlockCost+len(alt)+len(b.Image.Href)) {
			return
		}
		if alt != "" {
			sh.cleaned.Add(counts)
		}
	}
	if drawn && object != "" && sh.b.cfg.ObjectReads != nil && !icon && !pic.Info.Icon {
		// A file that is read has the text, but for the label of an icon.
		reads, over := sh.b.cfg.ObjectReads(sh.ctx, object)
		drawn, sh.budget = !reads, sh.budget || over
	}
	if drawn {
		sh.place(text, 0) // taken from the budget where the notes are settled (metafile.Texts)
	}
}

// wordArt adds the text of a shape that draws its text as a picture of
// letters, which the shape keeps as a property.
func (sh *sheet) wordArt() {
	sh.paragraphs([]byte(sh.shape.props.String(officeart.PropUnicodeText)))
}

// paragraphs adds text of the current shape, which is raw cleaned, a
// block for each of its paragraphs that has text. What cleaning counted
// is counted for the paragraphs given.
func (sh *sheet) paragraphs(raw []byte) {
	text, counts := clean.StringCounts(raw, clean.Prose)
	end := 0 // of the paragraph, in text
	given := 0
	for i, para := range strings.Split(text, "\n") {
		if i > 0 {
			end++
		}
		end += len(para)
		para = strings.TrimSpace(para)
		if para == "" {
			continue
		}
		if !sh.place(gofastcore.Block{Kind: gofastcore.KindParagraph, Text: para}, gofastcore.BlockCost+len(para)) {
			if counts != (clean.Counts{}) {
				sh.cleaned.Add(warn.CleanedTo(string(raw), clean.Prose, given))
			}
			return
		}
		given = end
	}
	sh.cleaned.Add(counts)
}

// shapeText reads the text of a shape that is not a note (the TxO record
// and the CONTINUE records after it).
func (sh *sheet) shapeText(b []byte) {
	if len(b) < 14 {
		return
	}
	cch := int(le.Uint16(b[10:]))
	c := &sh.c
	if cch == 0 || !c.cont() || len(c.b) == 0 {
		return
	}
	if len(sh.floating) >= warn.MaxShapes {
		sh.lost.Add(warn.CapShapes, 1)
		return
	}
	wide := c.b[0]&1 != 0
	c.b = c.b[1:]
	raw, _ := c.chars(reuse(sh.raw), cch, wide)
	sh.raw = raw
	sh.paragraphs(raw)
}

// The flags of an Obj record's FtPioGrbit ([MS-XLS] 2.5.139: ft 0x0008).
const (
	pioIcon  = 0x0008 // fIcon: the object is shown as an icon
	pioCtl   = 0x0010 // fCtl: it is an ActiveX control
	pioPrstm = 0x0020 // fPrstm: its state is in the Ctls stream, not in a storage of its own
)

// pictFlags returns the flags of an Obj record's FtPioGrbit, 0 where it has
// none.
func pictFlags(b []byte) uint16 {
	for at := 0; at+4 <= len(b); {
		ft, cb := le.Uint16(b[at:]), int(le.Uint16(b[at+2:]))
		body := b[at+4:]
		switch {
		case ft == 0x0000: // FtEnd
			return 0
		case ft == 0x0008: // FtPioGrbit
			if len(body) < 2 {
				return 0
			}
			return le.Uint16(body)
		case ft == 0x0009 || cb > len(body): // FtPictFmla comes after it
			return 0
		}
		at += 4 + cb
	}
	return 0
}

// storageOf reads the number of an embedded object's storage from an Obj
// record's FtPictFmla ([MS-XLS] 2.5.142: after its formula,
// lPosInCtlStm, which names the storage MBD and the number in eight hex
// digits); ok is false where the record has none.
func storageOf(b []byte) (uint32, bool) {
	for at := 0; at+4 <= len(b); {
		ft, cb := le.Uint16(b[at:]), int(le.Uint16(b[at+2:]))
		body := b[at+4:]
		switch {
		case ft == 0x0000: // FtEnd
			return 0, false
		case ft == 0x0009: // FtPictFmla
			if len(body) < 2 {
				return 0, false
			}
			n := 2 + int(le.Uint16(body))
			if n+4 > len(body) || n+4 > cb {
				return 0, false
			}
			return le.Uint32(body[n:]), true
		case cb > len(body):
			return 0, false
		}
		at += 4 + cb
	}
	return 0, false
}
