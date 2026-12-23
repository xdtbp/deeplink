package doc

import (
	"unicode/utf16"
)

// The keys of the note of a form field's code that name the macros the
// field runs when it is entered and when it is left (FFData's
// xstzEntryMcr and xstzExitMcr): the instruction to run something, given
// as text, as a field's code is. go-fast-ooxml (w:entryMacro,
// w:exitMacro) and go-fast-rtf (\ffentrymcr, \ffexitmcr) give theirs
// under the same keys.
const (
	AttrEntryMacro = "entry_macro"
	AttrExitMacro  = "exit_macro"
)

// maxChoices bounds the entries of a drop-down form field read (Word
// allows 25).
const maxChoices = 1024

// formField is what a form field's data says ([MS-DOC] 2.9.78 FFData,
// in the binary data of a NilPICFAndBinData of the Data stream, 2.9.158):
// its kind (0 a text box, 1 a check box, 2 a drop-down list), its name,
// whether a check box is ticked, the macros Word runs when the field is
// entered and when it is left (xstzEntryMcr, xstzExitMcr), and the
// entries of a drop-down list, with its state (iRes, res) and the entry
// it starts with (wDef, def), which say the one that is chosen
// (chosenEntry).
type formField struct {
	kind        int
	name        string
	checked     bool
	entry, exit string
	entries     []string
	res, def    int
}

// chosenEntry is the entry a drop-down list shows, as the file writes
// it: the one its state names (iRes, counted from 0); else, where the
// state is 25 for a list that has no entry 25 (resDefault: the state
// says none of its own; Word's lists hold 25 entries at most), the one
// the list starts with (wDef). It is the rule go-fast-rtf reads
// \ffres25 by: in a list that does have an entry 25, the state names
// it. ok is false where it is no such list, or the entry named is not
// among those kept of the list: nothing is guessed.
func (ff *formField) chosenEntry() (text string, ok bool) {
	if ff.kind != 2 {
		return "", false
	}
	n := ff.res
	if n == resDefault && len(ff.entries) <= resDefault {
		n = ff.def
	}
	if n >= len(ff.entries) {
		return "", false
	}
	return ff.entries[n], true
}

// resDefault is the state of a check box or of a drop-down list
// (FFDataBits.iRes) that says none of its own; the box then has its
// default state, wDef, as a .docx check box with no w:checked has its
// w:default (go-fast-ooxml), and the list the entry wDef names, as a
// .docx list with no w:result has the one its w:default names.
// [MS-DOC] 2.9.79 calls 25 undefined, treated as unchecked; LibreOffice
// gives wDef: its test file checkbox-radiobutton.doc has a box whose
// text says it is checked, with iRes 25 and wDef 1, and LibreOffice's
// HTML export test requires that box checked.
const resDefault = 25

// readFormField reads the form field data at the given place of the Data
// stream; ok is false where it is not there or breaks off.
func readFormField(data []byte, at uint32) (ff formField, ok bool) {
	if int64(at)+6 > int64(len(data)) {
		return ff, false
	}
	lcb, header := int64(int32(le.Uint32(data[at:]))), int64(le.Uint16(data[at+4:]))
	end := min(int64(at)+lcb, int64(len(data)))
	if header < 6 || int64(at)+header > end {
		return ff, false
	}
	b := data[int64(at)+header : end]
	if len(b) < 10 || le.Uint32(b) != 0xFFFFFFFF {
		return ff, false
	}
	bits := le.Uint16(b[4:]) // FFDataBits (2.9.79): iType, then iRes
	ff.kind = int(bits & 3)
	res := bits >> 2 & 0x1F
	b = b[10:] // version, bits, cch, hps
	// An Xstz: a count of characters, the characters, and a null.
	xstz := func() (string, bool) {
		if len(b) < 2 {
			return "", false
		}
		n := int(le.Uint16(b))
		if 2+2*n+2 > len(b) {
			return "", false
		}
		s := wideUnits(b[2 : 2+2*n])
		b = b[2+2*n+2:]
		return s, true
	}
	var name string
	if name, ok = xstz(); !ok {
		return ff, false
	}
	ff.name = name
	if ff.kind == 0 {
		if _, ok = xstz(); !ok { // the default text
			return ff, false
		}
	} else {
		if len(b) < 2 {
			return ff, false
		}
		// The default state or entry (wDef): a check box's where its
		// own state (iRes) is resDefault. A box is ticked where the
		// state is anything but 0 (unchecked).
		if ff.kind == 1 {
			if res == resDefault {
				res = le.Uint16(b)
			}
			ff.checked = res != 0
		}
		// A list's state and the entry it starts with (chosenEntry).
		if ff.kind == 2 {
			ff.res, ff.def = int(res), int(le.Uint16(b))
		}
		b = b[2:]
	}
	var texts [5]string // the format, the help and status texts, the macros
	for i := range texts {
		if texts[i], ok = xstz(); !ok {
			return ff, false
		}
	}
	ff.entry, ff.exit = texts[3], texts[4]
	if ff.kind != 2 {
		return ff, true
	}
	// The entries: an STTB of Unicode strings with no extra data.
	if len(b) < 6 || le.Uint16(b) != 0xFFFF {
		return ff, false
	}
	count := int(le.Uint16(b[2:]))
	b = b[6:]
	for i := 0; i < count && len(ff.entries) < maxChoices; i++ {
		if len(b) < 2 {
			return ff, false
		}
		n := int(le.Uint16(b))
		if 2+2*n > len(b) {
			return ff, false
		}
		ff.entries = append(ff.entries, wideUnits(b[2:2+2*n]))
		b = b[2+2*n:]
	}
	return ff, true
}

// wideUnits reads UTF-16 text, all of it.
func wideUnits(b []byte) string {
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = le.Uint16(b[2*i:])
	}
	return string(utf16.Decode(u))
}
