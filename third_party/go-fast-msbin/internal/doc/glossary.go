package doc

import (
	"context"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/numbering"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// A template keeps its AutoText in a glossary document: a second
// document in the same streams, whose file information block is at
// pnNext x 512 in the WordDocument stream and says it holds only AutoText
// (fGlsy) ([MS-DOC] 2.5.2). Its main text is the AutoText items one
// after another: PlcfGlsy says where each begins (2.9.194), SttbfGlsy
// names each (2.9.287), with its kind beside it (LEGOXTR_V11, 2.9.130: a
// named AutoText item, or a formatted AutoCorrect item). They are what
// the template keeps for its author to insert, and does not show in its
// body: each is read as the body is read, into the stored part, its
// blocks marked stored building_block with the item's name, as
// go-fast-ooxml gives a .dotx file's glossary document. A named
// AutoText item is in the gallery Word gives AutoText ("autoTxt"); an
// AutoCorrect item has no gallery.

// Flags of the FIB's base.
const (
	fibDot  = 0x0001 // the file is a template
	fibGlsy = 0x0002 // the document holds only AutoText
)

// The glossary's own structures, by their place among the pairs of the
// FIB.
const (
	fcSttbfGlsy = 9
	fcPlcfGlsy  = 10
)

// galleryAutoText is the gallery of a named AutoText item, as Word names
// it in a .dotx file (w:gallery "autoTxt").
const galleryAutoText = "autoTxt"

// glossary is the AutoText of a template: its document, and where each
// item begins in its main text, with its name and gallery.
type glossary struct {
	d       *Doc
	names   []string
	counts  []clean.Counts // what cleaning counted in each name
	gallery []string
	cps     []int64 // one more than names: where each item begins, and where the last ends
}

// openGlossary opens the glossary document of a template, if it has one
// with an item that has text.
func openGlossary(f *fib, stream []byte, table func(name string) []byte, opts *gofastcore.Options, cfg Config) *glossary {
	if f.pnNext == 0 || f.flags&fibDot == 0 || f.flags&fibGlsy != 0 {
		return nil
	}
	at := int64(f.pnNext) * 512
	if at >= int64(len(stream)) {
		return nil
	}
	gf, err := readFIB(stream[at:])
	if err != nil || gf.flags&fibGlsy == 0 {
		return nil
	}
	cfg.Stored, cfg.HasStored = nil, false
	gd := Open(gf, stream, table(gf.table), opts, cfg)
	gd.store = "image-a" // it has a store of its own
	g := &glossary{d: gd}
	b := gf.part(gd.table, fcSttbfGlsy)
	if len(b) < 6 || le.Uint16(b) != 0xFFFF {
		return nil
	}
	count, extra := int(le.Uint16(b[2:])), int(le.Uint16(b[4:]))
	b = b[6:]
	for i := 0; i < count && len(b) >= 2 && len(g.names) < maxNotes; i++ {
		n := int(le.Uint16(b))
		b = b[2:]
		if 2*n+extra > len(b) {
			break
		}
		name, counts := clean.StringCounts([]byte(wide(b[:2*n])), clean.Prose)
		g.names, g.counts = append(g.names, clean.Label(name)), append(g.counts, counts)
		gallery := ""
		if extra >= 1 && b[2*n] == 0x00 {
			gallery = galleryAutoText
		}
		g.gallery = append(g.gallery, gallery)
		b = b[2*n+extra:]
	}
	cps, _ := plc(gf.part(gd.table, fcPlcfGlsy), 0)
	if len(cps) < 2 {
		return nil
	}
	// The last position is not one; the one before ends the last item.
	cps = cps[:len(cps)-1]
	n := min(len(g.names), len(cps)-1)
	g.names, g.gallery, g.cps = g.names[:n], g.gallery[:n], cps[:n+1]
	for i := range g.cps {
		g.cps[i] = min(g.cps[i], gf.ccpText)
	}
	if !g.hasText() {
		return nil
	}
	return g
}

// hasText reports whether an item has a character that is text: not a
// space, a paragraph or cell mark, or a mark of a field.
func (g *glossary) hasText() bool {
	t := &g.d.txt
	for i := range t.pieces {
		p := &t.pieces[i]
		lo, hi := max(p.cp, g.cps[0]), min(p.end(), g.cps[len(g.cps)-1])
		for cp := lo; cp < hi; cp++ {
			at := p.fcOf(cp)
			var c uint16
			if p.narrow {
				if at >= int64(len(t.stream)) {
					break
				}
				c = uint16(t.stream[at])
			} else {
				if at+1 >= int64(len(t.stream)) {
					break
				}
				c = le.Uint16(t.stream[at:])
			}
			if c > ' ' && c != 0xA0 {
				return true
			}
		}
	}
	return false
}

// read reads the items into the stored part, each as the body is read,
// its blocks marked as a building block's. What they hold that is
// counted (pictures outside the file, DDE fields, content of kinds not
// read) is counted in the stored part's result as the body's is.
func (g *glossary) read(ctx context.Context, p *stored.Part) (r *reader) {
	r = &reader{d: g.d, ctx: ctx, room: p.Room()}
	r.num = &numbering.Counter{Unknown: &r.unknownFormats}
	r.papx, r.chpx = g.d.papxBins, g.d.chpxBins
	for i := range g.names {
		if r.cut || p.Full() {
			break
		}
		lo, hi := g.cps[i], g.cps[i+1]
		if lo >= hi {
			continue
		}
		blocks := r.story(lo, hi)
		named := false
		for k := range blocks {
			b := &blocks[k]
			if b.Attrs[gofastcore.AttrStored] == "" {
				if b.Attrs == nil {
					b.Attrs = map[string]string{}
				}
				b.Attrs[gofastcore.AttrStored] = gofastcore.StoredBuildingBlock
				if g.names[i] != "" {
					b.Attrs[gofastcore.AttrName] = g.names[i]
					named = true
				}
				if g.gallery[i] != "" {
					b.Attrs[gofastcore.AttrGallery] = g.gallery[i]
				}
			}
		}
		if named {
			r.cleaned.Add(g.counts[i])
		}
		p.Blocks = append(p.Blocks, blocks...)
	}
	if r.cut {
		p.Cut()
	}
	r.lost.Merge(&g.d.lost)
	// What cleaning counted in names and values is said with the text's.
	r.cleaned.Add(r.lost.TakeCleaned())
	p.Lost.Merge(&r.lost)
	if r.keptDates > 0 {
		p.Warn(gofastcore.SeverityInfo, gofastcore.WarnInputRepaired, keptDatesMessage(r.keptDates))
	}
	warn.Cleaned(p.Warn, r.cleaned, "the building blocks")
	if msg := r.unknownFormats.Message(); msg != "" {
		p.Warn(gofastcore.SeverityWarning, gofastcore.WarnTextNumberingFormatUnknown, msg)
	}
	return r
}
