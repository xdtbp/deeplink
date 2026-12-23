package gofastmsbin

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/oleps"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// linkedProperty marks, in the identifier of a custom property, the
// companion that says which bookmark or cell the property is linked to;
// it is not a property of its own.
const linkedProperty = 0x01000000

// metadata reads the document's properties from its two property-set
// streams: has says whether there is a stream of a name, and open opens
// it. A stream that is missing gives nothing; one that is damaged gives
// what could be read of it, and a warning.
// customProp is a property the author or a program defined: given in the
// stored part as custom_property, with its name.
type customProp struct{ name, value string }

func metadata(has func(name string) bool, open func(name string) (unit.Stream, error)) (m gofastcore.Metadata, ws []gofastcore.Warning, damaged []string, customs []customProp) {
	var lost warn.Lost
	undecoded, custom := 0, 0
	// cleaned counts what cleaning the names and values did: control
	// characters removed, and code points from U+0080 to U+009F read as
	// windows-1252 characters or replaced by U+FFFD.
	var cleaned clean.Counts
	var dates []gofastcore.Warning // of the dates kept as written in Metadata.Extra
	customDates := 0               // the custom properties whose date is kept as written
	// text cleans the value of a property that is given, held to
	// warn.MaxPropertyValue as it is given: the stream's reader held it
	// as stored, and decoding and cleaning can make text longer than it
	// was read (warn.CleanBounded). It is called for a value that is
	// given only: what is given nowhere raises no count, and is not cut.
	text := func(v oleps.Value) string {
		s, n, over := warn.CleanBounded([]byte(v.String()), clean.Prose, warn.MaxPropertyValue)
		cleaned.Add(n)
		if v.Cut || over > 0 {
			lost.AddCut(warn.CapPropertyValue, 1, v.Left+int64(over))
		}
		return s
	}
	extra := func(key, v string) {
		if v == "" {
			return
		}
		if m.Extra == nil {
			m.Extra = map[string]string{}
		}
		m.Extra[key] = v
	}
	// field and list fill a field of the metadata from a value that has
	// text; one that has none leaves it as it is.
	field := func(to *string, v oleps.Value) {
		if s := text(v); s != "" {
			*to = s
		}
	}
	list := func(to *[]string, v oleps.Value) {
		if s := text(v); s != "" {
			*to = []string{s}
		}
	}
	// date fills the field to of the metadata from the date v, which
	// what names in a message. One that is not a date that can be read
	// fills nothing: it is kept as written, the number in decimal, in
	// Metadata.Extra under key (the key go-fast-ooxml keeps the same
	// date under), and said in the words go-fast-ooxml, go-fast-odf,
	// go-fast-pdf and go-fast-rtf say it in.
	date := func(to *time.Time, v oleps.Value, key, what string) {
		if v.Written == "" {
			if !v.Time.IsZero() {
				*to = v.Time
			}
			return
		}
		extra(key, v.Written)
		dates = append(dates, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityInfo,
			Message: fmt.Sprintf("%s is not a date that can be read; it is kept as written in Metadata.Extra[%q]", what, key)})
	}
	for _, name := range []string{oleps.SummaryStream, oleps.DocSummaryStream} {
		if !has(name) {
			continue
		}
		label := strings.TrimPrefix(name, "\x05")
		s, err := open(name)
		if err != nil {
			damaged = append(damaged, propertyStream(label))
			continue
		}
		data, cut, err := unit.ReadAll(s, oleps.MaxStream)
		res := oleps.Read(data)
		if res.Damaged || cut || err != nil {
			damaged = append(damaged, propertyStream(label))
		}
		undecoded += res.Undecoded
		lost.Add(warn.CapProperties, res.Past)
		for i := range res.Sets {
			set := &res.Sets[i]
			switch set.Kind {
			case oleps.Summary:
				for _, p := range set.Properties {
					if p.Value.Type == oleps.Time {
						switch p.ID {
						case oleps.PIDCreated:
							date(&m.Created, p.Value, "created", "the PIDSI_CREATE_DTM of the summary information")
						case oleps.PIDSaved:
							date(&m.Modified, p.Value, "modified", "the PIDSI_LASTSAVE_DTM of the summary information")
						case oleps.PIDPrinted:
							// When the document was last printed: under
							// "printed", the one key of the series for
							// it, in the form go-fast-ooxml gives a
							// .docx's cp:lastPrinted in (W3CDTF, in UTC,
							// as a FILETIME is). One that is not a date
							// that can be read is kept as written there
							// too, and said as of the other dates; a
							// FILETIME of zero is no date.
							var printed time.Time
							date(&printed, p.Value, "printed", "the PIDSI_LASTPRINTED of the summary information")
							if !printed.IsZero() {
								extra("printed", printed.UTC().Format(time.RFC3339Nano))
							}
						}
					}
					switch p.ID {
					case oleps.PIDTitle:
						field(&m.Title, p.Value)
					case oleps.PIDSubject:
						field(&m.Subject, p.Value)
					case oleps.PIDAuthor:
						list(&m.Authors, p.Value)
					case oleps.PIDKeywords:
						list(&m.Keywords, p.Value)
					case oleps.PIDComments:
						extra("description", text(p.Value))
					case oleps.PIDTemplate:
						extra("template", text(p.Value))
					case oleps.PIDLastAuthor:
						extra("last_modified_by", text(p.Value))
					case oleps.PIDRevision:
						extra("revision", text(p.Value))
					case oleps.PIDAppName:
						field(&m.Application, p.Value)
					}
				}
			case oleps.DocSummary:
				for _, p := range set.Properties {
					switch p.ID {
					case oleps.PIDCategory:
						extra("category", text(p.Value))
					case oleps.PIDManager:
						extra("manager", text(p.Value))
					case oleps.PIDCompany:
						extra("company", text(p.Value))
					case oleps.PIDContentStatus:
						extra("content_status", text(p.Value))
					case oleps.PIDVersion:
						// The version of the program: the major number in
						// the high half, the minor in the low.
						if p.Value.Type == oleps.Int && p.Value.Int > 0 {
							extra("app_version", fmt.Sprintf("%d.%04d", p.Value.Int>>16&0xFFFF, p.Value.Int&0xFFFF))
						}
					}
				}
			case oleps.User:
				for _, p := range set.Properties {
					if p.Name == "" || p.ID&linkedProperty != 0 || p.Value.Type == oleps.None {
						continue
					}
					if custom == warn.MaxCustomProps {
						lost.Add(warn.CapCustomProps, 1)
						continue
					}
					key, n, over := warn.CleanBounded([]byte(p.Name), clean.Prose, warn.MaxPropertyName)
					key = clean.Label(key) // its line ends and tabs are spaces
					if key == "" {
						continue
					}
					cleaned.Add(n)
					if left := p.NameLeft + int64(over); left > 0 {
						lost.AddCut(warn.CapPropertyName, 1, left)
					}
					custom++
					value := text(p.Value)
					if p.Value.Written != "" {
						// A date that is not a date that can be read: the
						// number as written.
						value = p.Value.Written
						customDates++
					}
					customs = append(customs, customProp{key, value})
				}
			}
		}
	}
	ws = append(ws, lost.Warnings()...)
	ws = append(ws, dates...)
	if customDates > 0 {
		ws = append(ws, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityInfo,
			Message: customDatesMessage(customDates)})
	}
	if undecoded > 0 {
		ws = append(ws, gofastcore.Warning{Code: gofastcore.WarnTextUnmappedGlyphs, Severity: gofastcore.SeverityWarning,
			Message: fmt.Sprintf("%d characters of the document properties, in a code page that does not define them or is not known here, are U+FFFD", undecoded)})
	}
	warn.Cleaned(func(severity gofastcore.Severity, code, message string) {
		ws = append(ws, gofastcore.Warning{Code: code, Severity: severity, Message: message})
	}, cleaned, "the document properties")
	return m, ws, damaged, customs
}

// customDatesMessage says that the dates of n custom properties are kept
// as written, in the words the dates of a Word document's notes are said
// in.
func customDatesMessage(n int) string {
	if n == 1 {
		return "1 date of a custom property is not a date that can be read; it is kept as written in the property's block"
	}
	return strconv.Itoa(n) + " dates of custom properties are not dates that can be read; they are kept as written in the properties' blocks"
}

// propertyStream is the message of input.stream_damaged for a stream of
// the document's properties that could not be read to its end.
func propertyStream(name string) string { return "the property stream " + name }
