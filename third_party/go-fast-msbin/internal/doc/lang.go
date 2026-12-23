package doc

import (
	"strconv"

	"github.com/go-fast-docs/go-fast-core/langid"
	"github.com/go-fast-docs/go-fast-core/numbering"
)

// The language of a list item's label. Three of the formats a level
// numbers in are a language's words and suffixes (ordinal, cardinalText
// and ordinalText: "1st", "One", "First"), and go-fast-core's numbering
// writes them in the language of the label (numbering.Lists.Language).
// A .doc file states the language of text among its character
// properties, as a language identifier (sprmCRgLid0_80 and sprmCRgLid0,
// [MS-DOC] 2.6.1).

// labelLanguage returns the language of the label of the list item
// whose paragraph ends with the mark at cp, as a language tag, or ""
// where the file states none. The first of these that states a language
// is the label's:
//
//   - the level of the list, in its own character properties
//     (LVL.grpprlChpx, which [MS-DOC] 2.4.6.3 applies to the number text
//     last);
//   - the paragraph's mark, whose character properties Word writes the
//     label in: its own changes, then its character style, then its
//     paragraph's style with the styles that one is based on ([MS-DOC]
//     2.4.6.6);
//   - the paragraph style the level belongs to (LSTF.rgistdPara, which
//     [MS-DOC] 2.4.6.3 applies to the number text): in most files the
//     paragraph's own style, which the mark has read already.
//
// It is the order go-fast-ooxml and go-fast-rtf take the language in
// (the level's run properties, the paragraph mark's, the styles'), with
// one difference the format forces: a .doc file has no language of the
// document under its styles, where a .docx file has its document
// defaults and an RTF file \deflang. [MS-DOC] 2.6.1 says of both
// changes "By default, the text language is undefined", and the
// language identifier of the file's header (FibBase.lid) is that of the
// program that wrote the file ("the install language of the
// application"), not of its text, so it is not taken. Nothing is
// guessed from the text. The language for East Asian text and the one
// for right-to-left text (sprmCRgLid1, sprmCLidBi) are not a label's.
//
// A language identifier is read by go-fast-core's langid.Tag, the table
// of [MS-LCID] 2.2 (LCID Structure, Language ID): "fr-FR" for 0x040C,
// "fr-CA" for 0x0C0C, and "fr" for an identifier of French the table
// does not name, as go-fast-rtf reads the identifiers of \lang. 0x0400
// states no language and leaves the one stated before it (chp.apply),
// and an identifier langid.Tag gives no tag has none here: the label
// then has no language, and nothing is made up for it. go-fast-core's numbering writes French for a tag whose
// language is "fr" ("fr-CA" as "fr-FR") and English for every other tag
// and for none.
func (r *reader) labelLanguage(p *pap, st *style, level int, cp int64) string {
	d := r.d
	lv := d.lists.Level(int(p.ilfo), level)
	if lid := d.levelLid[lv]; lid != 0 {
		tag, _ := langid.Tag(uint32(lid))
		return tag
	}
	if c, ok := r.markProps(cp, st); ok && c.lid != 0 {
		tag, _ := langid.Tag(uint32(c.lid))
		return tag
	}
	if inst := d.lists.Instances[int(p.ilfo)]; inst != nil {
		if def := d.lists.Definitions[inst.Definition]; def != nil && def.Levels[level].Style != "" {
			if istd, err := strconv.ParseUint(def.Levels[level].Style, 10, 16); err == nil {
				if s := d.styles.get(uint16(istd)); s != nil {
					tag, _ := langid.Tag(uint32(s.chp.lid))
					return tag
				}
			}
		}
	}
	return ""
}

// wordsFormat reports whether a number format is written in a
// language's words or suffixes (numbering.FormatNumberIn).
func wordsFormat(format string) bool {
	return format == "ordinal" || format == "cardinalText" || format == "ordinalText"
}

// noteLevel records what is read of a level of a list beside what
// numbering.Level holds: the language its character properties state,
// and whether its format is a language's.
func (d *Doc) noteLevel(l *numbering.Level, lid uint16) {
	if wordsFormat(l.Format) {
		d.listWords = true
	}
	if lid == 0 {
		return
	}
	if d.levelLid == nil {
		d.levelLid = map[*numbering.Level]uint16{}
	}
	d.levelLid[l] = lid
}
