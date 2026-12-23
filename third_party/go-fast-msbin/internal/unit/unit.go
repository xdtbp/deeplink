// Package unit is what the readers of the three formats have in common
// when a document is read a part at a time: a Word document's one body,
// a workbook's sheets, a presentation's slides.
package unit

import (
	"context"
	"io"
	"sort"
	"time"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/picture"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Stream is a stream of the file as a reader sees it: the bytes of a
// stream of the compound file, decrypted where the file is encrypted.
// The readers take their input through it, so that what lies underneath
// (the compound file, a cipher over it) is not their concern.
type Stream interface {
	io.ReaderAt
	Size() int64
}

// ReadAll reads a whole stream, or its first limit bytes if it is longer;
// cut says it was.
func ReadAll(s Stream, limit int64) (data []byte, cut bool, err error) {
	n := s.Size()
	if n > limit {
		n, cut = limit, true
	}
	data = make([]byte, n)
	got, err := s.ReadAt(data, 0)
	if got == len(data) {
		err = nil
	}
	return data[:got], cut, err
}

// Result is what reading one part gives: the part, and what reading it
// found out about the document as a whole.
type Result struct {
	Part gofastcore.Part
	// Marks says which of the part's pictures are cropped, turned or
	// mirrored, or are JPEGs of printing inks; nil where none can be.
	Marks *picture.Marks
	Tally
}

// Tally is what reading one part found out about the document as a
// whole. It is small, and is kept when the part itself has been handed
// on.
type Tally struct {
	// Unread counts content of kinds that are not read, by the Unread
	// constants: dialog sheets, formulas that could not be turned back
	// into text, sounds and videos, and the like.
	Unread map[string]int
	// Damaged names what could not be read to its end.
	Damaged []string
	// External counts references to things outside the file other than
	// hyperlinks; Programs, actions that start a program, open a file or
	// run a macro.
	External, Programs int
	// Active is active content the part (or the document as a whole)
	// holds, by kind: all of it is said in one input.active_content.
	Active []gofastcore.Active
	// Macros says the part is a sheet of macros.
	Macros bool
	// Limited says a limit cut the reading short, in this part or in
	// something it shares with others. What was read up to a limit
	// depends on what else was being read at the time, so a document
	// with a part so marked is read again, in order.
	Limited bool
	// Warnings are warnings about the document that the reader has made
	// itself.
	Warnings []gofastcore.Warning
	// CharsCut counts the character locations of a Word document's part
	// cut at the last position a Word file can state (internal/doc), said
	// once for the document.
	CharsCut int
	// Twice counts the records of a workbook's cells left out because
	// another record of the sheet writes the same cell (internal/xls).
	Twice int
	// NoString and BadResult count the Formula records of a workbook
	// that state no result that can be read (internal/xls): one whose
	// result is text with no String record after it, and one whose
	// result is of no kind the format has.
	NoString, BadResult int
	// StrayString and ShortCell count the records of a workbook's sheets
	// that are passed over as they give no cell (internal/xls): a String
	// record where no formula awaits one, and a record of a cell too
	// short for a cell to be read from it.
	StrayString, ShortCell int
	// NameCleaned is what cleaning counted in the name of a workbook's
	// sheet, and Given the texts the part gives that are counted once for
	// the document (internal/xls: shared strings, names of formulas).
	NameCleaned clean.Counts
	Given       []int32
	// Drawings is what there is to say of the drawings of Windows (WMF,
	// EMF) that the part shows, each once for the document however many
	// parts show it; nil where that is nothing.
	Drawings *metafile.Remarks
}

// Empty reports whether the tally holds nothing to say: a File keeps
// only the tallies that are not empty. A field added to Tally is added
// here.
func (t *Tally) Empty() bool {
	return len(t.Unread) == 0 && len(t.Damaged) == 0 && t.External == 0 && t.Programs == 0 && len(t.Active) == 0 &&
		!t.Macros && !t.Limited && len(t.Warnings) == 0 && t.CharsCut == 0 && t.Twice == 0 &&
		t.NoString == 0 && t.BadResult == 0 && t.StrayString == 0 && t.ShortCell == 0 &&
		t.NameCleaned == clean.Counts{} && len(t.Given) == 0 && t.Drawings.Empty()
}

// Source is a document opened by the reader of its format. All its
// methods are safe for concurrent use.
type Source interface {
	// Len returns the number of parts.
	Len() int
	// Stored returns the index of the stored part (gofastcore.PartStored),
	// which is the last, or -1 if the document has none.
	Stored() int
	// Noun names a part of this format, in the plural: "sheets".
	Noun() string
	// Begin starts a pass over the document: the limits count from here.
	Begin()
	// Read reads the part with the given index, from 0. It always returns
	// a part: one that could not be read says so in its warnings.
	Read(ctx context.Context, index int) *Result
	// Limited reports whether a limit has cut short anything the parts
	// share since the source was opened.
	Limited() bool
	// Summary turns what was found out while the parts were read into
	// warnings about the document. tallies are those of the parts read,
	// in the order of the parts.
	Summary(tallies []*Tally) []gofastcore.Warning
}

// HrefBytes is what the link targets of a block's spans take from the text
// budget, as go-fast-core asks of link targets: one address may be linked to
// any number of times, and counts each time it is written, once for each
// span, as go-fast-ooxml counts it.
func HrefBytes(spans []gofastcore.Span) int {
	n := 0
	for _, sp := range spans {
		n += len(sp.Href)
	}
	return n
}

// ImageHref reports whether an image that is itself a link is given where
// it leads (Image.Href). It is given whatever the options say:
// Options.Spans asks for links in Block.Spans, and Image.Href is a field
// of the image, not a span, as go-fast-rtf gives it. The one place the
// rule is made, for the three formats: "return opts != nil && opts.Spans"
// would give it only with links.
func ImageHref(opts *gofastcore.Options) bool { return true }

// AltAttribute is the name the three formats give a picture's
// alternative text: the property wzDescription of the shape that shows
// it ([MS-ODRAW] 2.3.4.3).
const AltAttribute = "wzDescription"

// AltNote is the block that keeps a picture's alternative text where
// pictures are not asked for (Options.Images is ImagesNone), as
// go-fast-core's README has it for every library: a note of type
// attribute with the text, and in "attribute" the format's own name for
// it. It stands where the image block would, with that block's place
// and what the file declares of the picture (hidden), which the caller
// sets, and nothing else of the picture (no link, name, size or child);
// it costs what AltCost says. A picture with no alternative text gives no note: call it only
// for a text that is not empty.
func AltNote(alt string) gofastcore.Block {
	return gofastcore.Block{Kind: gofastcore.KindNote, Text: alt,
		Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteAttribute, "attribute": AltAttribute}}
}

// OfPicture reports whether b is a note of what a picture says: its
// alternative text (AltNote), or the text that a drawing of Windows draws.
// A part that holds pictures and nothing else is part.image_only whatever
// Options.Images is, so such a note is not counted as text of the part there.
func OfPicture(b *gofastcore.Block) bool {
	if b.Kind != gofastcore.KindNote {
		return false
	}
	typ := b.Attrs[gofastcore.AttrNoteType]
	return typ == gofastcore.NotePictureText || typ == gofastcore.NoteAttribute && b.Attrs["attribute"] == AltAttribute
}

// AltCost is what the note of AltNote takes from the text budget.
func AltCost(alt string) int { return gofastcore.BlockCost + len(alt) }

// The kinds of content that are not read, as input.unread_content names
// them, each by its name for one (the key of Tally.Unread); unreadMany
// gives the name for any other number. The message is go-fast-core's
// UnreadContentMessage, as in every library.
const (
	UnreadDialogSheets = "dialog sheet"
	UnreadFormulas     = "formula not read back"
	// A sound or a video of a presentation, of its list of objects or of
	// its collection of sounds: named as go-fast-ooxml names a clip on a
	// slide.
	UnreadClips      = "audio or video clip"
	UnreadTextBoxes5 = "text box of Excel 5/95"
	UnreadDropDowns  = "drop-down list of a form field (its entries)"
	UnreadCheckBoxes = "check box of a form field (its state)"
	// An embedded object that is an equation of Equation Editor or
	// MathType ("Equation Native") and is not read as text: not a file to
	// hand on (go-fast-core's oleobject).
	UnreadEquations = "equation"
	// Comment text of a Word 6/95 document whose references cannot be
	// read, and a story of its headers' text that no section's flags
	// name as a header or footer.
	UnreadComments6 = "comment (Word 6/95)"
	UnreadHeaders6  = "header or footer (Word 6/95)"
	// A text box of the headers' story of a Word 97-2003 document that no
	// shape of a header or footer given holds: nothing in the file says
	// which header or footer, or which section's, it belongs to, and so it
	// is not given (a text box of the main text that no shape holds is
	// given after the text, which it belongs to).
	UnreadHeaderTextBoxes = "text box of the headers and footers that no header or footer holds"
	// A paragraph of a Word 6/95 document that the file says is numbered
	// (an outline level, a heading style's numbers, a numbered list) and
	// that is given without its number: Word counts the number as it
	// lays the page out, and how it counts it is not known here.
	UnreadNumbers6 = "numbered paragraph (its number)"
	// The glossary document of a Word 6/95 template, which keeps its
	// AutoText, where its structures do not tell its entries apart: not
	// read, and counted as one.
	UnreadGlossary6 = "AutoText glossary (Word 6/95)"
	// An entry of a Word 6/95 template's AutoText, where the glossary
	// document's structures tell its entries apart: not read. Where they
	// do not, the glossary is counted as one (UnreadGlossary6).
	UnreadAutoText6 = "AutoText entry (Word 6/95)"
	// A WordBasic macro of a Word 6/95 template: its code is WordBasic
	// in a tokenized form, which is not read; one made execute-only, its
	// code XORed with a key, is counted as such.
	UnreadWordBasic       = "WordBasic macro (its code not read)"
	UnreadWordBasicLocked = "execute-only WordBasic macro (its code not read)"
	// The modules of a VBA project that a workbook lists among its
	// sheets where the file has no VBA project that can be found: their
	// code is not read.
	UnreadModules = "VBA module sheet (its code)"
	// An action of a presentation that starts a program, opens a file or
	// runs a macro whose target (the macro's name, the program, the file)
	// is not text, as go-fast-pdf counts a Launch action's: the file keeps
	// no name of the macro or the program, or no address of the file.
	UnreadActions = "action whose target is not text"
	// A module of a VBA project whose source text is empty: removed, so
	// that only its compiled code (p-code) runs, or empty. The compiled
	// code is not read; the project is still active content. Worded as
	// go-fast-ooxml words it.
	UnreadNoSource = "VBA module with no source text (its compiled code not read)"
	// Speaker notes are text: what a notes page shows besides its text
	// and tables is counted and not read, by the kinds go-fast-ooxml
	// names, word for word.
	UnreadNotesPictures = "picture in speaker notes"
	UnreadNotesCharts   = "chart in speaker notes"
	UnreadNotesObjects  = "object in speaker notes"
	UnreadNotesMedia    = "audio or video clip in speaker notes"
)

// unreadMany names each kind for a number other than one.
var unreadMany = map[string]string{
	UnreadDialogSheets:    "dialog sheets",
	UnreadFormulas:        "formulas not read back",
	UnreadClips:           "audio or video clips",
	UnreadTextBoxes5:      "text boxes of Excel 5/95",
	UnreadDropDowns:       "drop-down lists of form fields (their entries)",
	UnreadCheckBoxes:      "check boxes of form fields (their state)",
	UnreadEquations:       "equations",
	UnreadComments6:       "comments (Word 6/95)",
	UnreadHeaders6:        "headers or footers (Word 6/95)",
	UnreadHeaderTextBoxes: "text boxes of the headers and footers that no header or footer holds",
	UnreadNumbers6:        "numbered paragraphs (their numbers)",
	UnreadModules:         "VBA module sheets (their code)",
	UnreadNoSource:        "VBA modules with no source text (their compiled code not read)",
	UnreadActions:         "actions whose targets are not text",
	UnreadGlossary6:       "AutoText glossaries (Word 6/95)",
	UnreadNotesPictures:   "pictures in speaker notes",
	UnreadNotesCharts:     "charts in speaker notes",
	UnreadNotesObjects:    "objects in speaker notes",
	UnreadNotesMedia:      "audio or video clips in speaker notes",
	UnreadAutoText6:       "AutoText entries (Word 6/95)",
	UnreadWordBasic:       "WordBasic macros (their code not read)",
	UnreadWordBasicLocked: "execute-only WordBasic macros (their code not read)",
}

// The kinds of active content, as input.active_content names them, the
// same in every go-fast library (go-fast-ooxml names its the same).
var (
	ActiveVBA        = gofastcore.Active{One: "VBA project (macros)", Many: "VBA projects (macros)", Stored: true}
	ActiveMacroSheet = gofastcore.Active{One: "macro sheet (Excel 4.0 macros)", Many: "macro sheets (Excel 4.0 macros)", Stored: true}
	ActiveAction     = gofastcore.Active{One: "action that starts a program, opens a file or runs a macro", Many: "actions that start a program, open a file or run a macro"}
	ActiveDDE        = gofastcore.Active{One: "DDE field, which asks another program for data", Many: "DDE fields, which ask another program for data"}
	// A Word MACROBUTTON field, which runs a macro when clicked, worded
	// as go-fast-odf words a text:execute-macro field.
	ActiveMacroField = gofastcore.Active{One: "field that runs a macro", Many: "fields that run a macro"}
	// A Word HYPERLINK field whose address is javascript: or vbscript:
	// (go-fast-core's fieldcode.ScriptLink), worded as go-fast-html
	// words such a link.
	ActiveScriptLink = gofastcore.Active{One: "address that runs a script (javascript:, vbscript:)", Many: "addresses that run a script (javascript:, vbscript:)"}
	// An ActiveX control: an object of a Word document whose ObjInfo
	// says so, an Obj record of a workbook with FtPioGrbit.fCtl, an
	// ExControlContainer of a presentation; worded as go-fast-rtf words
	// \objocx and go-fast-ooxml an activeX part.
	ActiveXControl = gofastcore.Active{One: "ActiveX control", Many: "ActiveX controls"}
	// A Word PRINT field, which sends its instruction's text to the
	// printer when the document is printed.
	ActivePrintField = gofastcore.Active{One: "field that sends code to the printer", Many: "fields that send code to the printer"}
	// A presentation's actions: what each would run is read as text into
	// a code block stored as a macro (Stored), but for those whose target
	// is not text (ActiveActionNotText), as go-fast-pdf words a Launch
	// action's.
	ActiveActionStored  = gofastcore.Active{One: ActiveAction.One, Many: ActiveAction.Many, Stored: true}
	ActiveActionNotText = gofastcore.Active{One: "action that starts a program, opens a file or runs a macro named by other than text",
		Many: "actions that start a program, open a file or run a macro named by other than text"}
	// The modules of a VBA project a workbook lists among its sheets
	// where no project is found: not read (UnreadModules).
	ActiveModules = gofastcore.Active{One: "VBA module sheet (macros)", Many: "VBA module sheets (macros)"}
	// The WordBasic macros of a Word 6/95 template, counted one by one:
	// their names are given in the stored part, their code is not read
	// (UnreadWordBasic).
	ActiveWordBasic = gofastcore.Active{One: "WordBasic macro", Many: "WordBasic macros"}
)

// Count returns kind with the count n.
func Count(kind gofastcore.Active, n int) gofastcore.Active {
	kind.N = n
	return kind
}

// Summarize turns what the tallies hold, and the names of what else could
// not be read, into the warnings every format gives for it: active
// content (one warning for every kind, each tally's Active), links to
// files outside, content of kinds that are not read, and what could not
// be read to its end.
func Summarize(tallies []*Tally, damaged []string) []gofastcore.Warning {
	var out []gofastcore.Warning
	var active []gofastcore.Active
	for _, t := range tallies {
		active = append(active, t.Active...)
	}
	if msg := gofastcore.ActiveContentMessage(active); msg != "" {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputActiveContent, Severity: gofastcore.SeverityInfo, Message: msg})
	}
	unread := map[string]int{}
	damaged = append([]string(nil), damaged...)
	for _, t := range tallies {
		for kind, n := range t.Unread {
			unread[kind] += n
		}
		damaged = append(damaged, t.Damaged...)
		out = append(out, t.Warnings...)
	}
	external := 0
	var drawings metafile.Remarks
	for _, t := range tallies {
		external += t.External
		drawings.Join(t.Drawings)
	}
	if w, ok := drawings.Limited(); ok {
		out = append(out, w)
	}
	if external > 0 {
		// Worded as every library words it. The places are not told
		// apart by kind here, so the message names none.
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputExternalReference, Severity: gofastcore.SeverityWarning, Message: gofastcore.ExternalReferenceMessage(external, "")})
	}
	items := drawings.Unread()
	for kind, n := range unread {
		items = append(items, gofastcore.Unread{N: n, One: kind, Many: unreadMany[kind]})
	}
	if msg := gofastcore.UnreadContentMessage(items); msg != "" {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputUnreadContent, Severity: gofastcore.SeverityWarning, Message: msg})
	}
	sort.Strings(damaged)
	var names warn.Names
	for _, name := range damaged {
		names.AddOnce(clean.Label(name))
	}
	if msg := names.Message(warn.DamagedOne, warn.DamagedMany); msg != "" {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputStreamDamaged, Severity: gofastcore.SeverityWarning, Message: msg})
	}
	return out
}

// ValidDate reports whether the calendar has the day: a month of 1 to 12
// and a day that month has in that year. A date a file states in
// numbers is checked with it before it is given as a date: one the
// calendar does not have (31 February) is not made into another.
func ValidDate(year, month, day int) bool {
	if month < 1 || month > 12 || day < 1 || day > 31 {
		return false
	}
	t := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	return t.Day() == day && int(t.Month()) == month
}
