// Package ppt reads PowerPoint presentations in the binary format of
// PowerPoint 97 to 2003 ([MS-PPT]): the PowerPoint Document stream, a tree
// of records, of which the presentation as it now stands is found through
// the edits the Current User stream leads to.
package ppt

import (
	"context"
	"encoding/binary"
	"io"
	"slices"
	"sort"
	"sync"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/inflate"
	"github.com/go-fast-docs/go-fast-core/symbol"
	"github.com/go-fast-docs/go-fast-msbin/internal/crypt"
	"github.com/go-fast-docs/go-fast-msbin/internal/media"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

var le = binary.LittleEndian

// Record types ([MS-PPT] 2.13.24).
const (
	rtDocument            = 0x03E8
	rtDocumentAtom        = 0x03E9
	rtSlide               = 0x03EE
	rtMainMaster          = 0x03F8
	rtSlideAtom           = 0x03EF
	rtNotes               = 0x03F0
	rtHandout             = 0x0FC9
	rtSlidePersistAtom    = 0x03F3
	rtSlideShowInfo       = 0x03F9
	rtVbaInfo             = 0x03FF
	rtVbaInfoAtom         = 0x0400
	rtExObjList           = 0x0409
	rtSoundCollection     = 0x07E4
	rtSound               = 0x07E6
	rtExAviMovie          = 0x1006
	rtExMCIMovie          = 0x1007
	rtExMIDIAudio         = 0x100D
	rtExCDAudio           = 0x100E
	rtExWAVAudioLink      = 0x1010
	rtExMediaAtom         = 0x1004
	rtPPDrawingGroup      = 0x040B
	rtPPDrawing           = 0x040C
	rtPlaceholderAtom     = 0x0BC3
	rtOutlineTextRef      = 0x0F9E
	rtTextHeaderAtom      = 0x0F9F
	rtTextCharsAtom       = 0x0FA0
	rtStyleTextPropAtom   = 0x0FA1
	rtTextBytesAtom       = 0x0FA8
	rtCString             = 0x0FBA
	rtExObjRefAtom        = 0x0BC1
	rtExOleObjAtom        = 0x0FC3
	rtExControl           = 0x0FEE // ExControlContainer: an ActiveX control ([MS-PPT] 2.10.10, 2.13.24)
	rtExEmbed             = 0x0FCC
	rtSlideListWithText   = 0x0FF0
	rtUserEditAtom        = 0x0FF5
	rtExOleObjStg         = 0x1011
	rtPersistDirectory    = 0x1772
	rtCryptSession        = 0x2F14
	rtProgTags            = 0x1388
	rtList                = 0x07D0
	rtBinaryTagData       = 0x138B
	rtStyleTextProp9      = 0x0FAC
	rtOutlineTextProps9   = 0x0FAE
	rtOutlineTextHeader9  = 0x0FAF
	rtExHyperlinkAtom     = 0x0FD3
	rtExHyperlink         = 0x0FD7
	rtSlideNumberMC       = 0x0FD8
	rtHeadersFooters      = 0x0FD9
	rtHeadersFootersAtom  = 0x0FDA
	rtTxInteractiveInfo   = 0x0FDF
	rtInteractiveInfo     = 0x0FF2
	rtInteractiveInfoAtom = 0x0FF3
	rtDateTimeMC          = 0x0FF7
	rtGenericDateMC       = 0x0FF8
	rtHeaderMC            = 0x0FF9
	rtFooterMC            = 0x0FFA
	rtRTFDateTimeMC       = 0x1015
	rtEnvironment         = 0x03F2
	rtFontEntityAtom      = 0x0FB7
	rtTxMasterStyleAtom   = 0x0FA3
	rtComment10           = 0x2EE0
	rtComment10Atom       = 0x2EE1
)

// Bounds on a presentation.
const (
	maxEdits   = 1 << 16              // edits followed back from the last
	maxPersist = 1 << 22              // objects of the persist directory
	maxFoot    = warn.MaxMasterPlaces // places for the date, the footer and the number kept of a master
)

// Config is what the caller gives beyond the streams.
type Config struct {
	// Pictures is the Pictures stream, which holds the pictures of the
	// presentation's shapes, or nil.
	Pictures []byte
	// Drawings is that stream where Pictures is nil as pictures are not asked
	// for: the drawings of Windows in it are read for the text in them.
	Drawings unit.Stream
	// CurrentEdit is where the Current User stream says the last edit
	// is in the PowerPoint Document stream.
	CurrentEdit uint32
	// Stored reads into the stored part what the file stores besides
	// what this reader finds (the source of its macros), or is nil.
	Stored func(ctx context.Context, part *stored.Part)
	// Chart reads the compound file of a Microsoft Graph chart into the
	// blocks of the chart, or reports that it is none. cut says the text
	// the document may hold ran out.
	Chart func(ctx context.Context, storage []byte) (blocks []gofastcore.Block, cut, ok bool)
	// Equation reads the compound file of an equation of the Equation
	// Editor into its linear form, and counts the characters Unicode has
	// nothing for. ok is false for a file that holds no equation that
	// can be read.
	Equation  func(storage []byte) (text string, unmapped int, ok bool)
	HasStored bool
	// Children is the number of the document's children before those that
	// Objects gives.
	Children int
	// ObjectReads reports whether an embedded object is a file that
	// Options.Child can be expected to read (Options.ReadsChild): the text
	// drawn in the picture of it is then in that child, and is not given
	// twice.
	ObjectReads func(o *Object) bool
	// Stream is the path of the PowerPoint Document stream in the
	// compound file, for the places of records (Location.Path).
	Stream string
}

// slideRef is a slide as the presentation lists it.
type slideRef struct {
	persist uint32
	id      uint32
	outline []byte // the records of its texts in the outline of the presentation
}

// Deck is a presentation opened for reading a slide at a time.
type Deck struct {
	data    []byte
	opts    *gofastcore.Options
	cfg     Config
	pics    media.Pictures
	persist map[uint32]uint32 // where each object is in the stream
	actions []actionBlock     // what the actions of the masters' placeholders would run (giveAction)
	unused  []*master         // the masters no slide follows, with content of their own (unusedMasters)
	// What the actions of the notes master and the handout master would
	// run that is given on the pages (paperActs).
	notesActs, handoutActs []actionBlock
	slides                 []slideRef
	masterRefs             []slideRef
	notes                  map[uint32]uint32 // the persist number of each notes page, by its number
	width                  float64           // of a slide, in points
	height                 float64
	store                  []officeart.StoreEntry
	objects                []uint32 // the persist numbers of the storages of embedded objects, the macros' among them
	controls               int      // the ActiveX controls of the list of objects (ExControlContainer)
	vba                    uint32   // the persist number of the storage of the VBA project, or 0
	damaged                []string
	found                  bool // the last edit was found by looking through the stream
	docLost                warn.Lost
	symbols                []symbol.Font     // of each font, if it is a symbol font
	links                  map[uint32]string // the addresses of the links, by number
	byRef                  map[uint32]uint32 // the storage of each embedded object, by the number shapes name it by
	icons                  map[uint32]bool   // the storages of those that are shown as an icon
	graphs                 map[uint32]bool   // the storages that hold a Microsoft Graph chart
	equations              map[uint32]bool   // the storages that are said to hold an equation
	unread                 map[string]int    // content of kinds that are not read: sounds, videos
	linked                 int               // pictures of the masters linked to files outside
	programs               int               // actions of the masters and the notes master that are active content
	first                  int               // the number of the first slide
	omitTitle              bool              // title slides show no date, footer or number
	slideHF, notesHF       headFoot          // what slides and notes pages show at head and foot
	// notesHFSaid says the presentation has a record of what notes pages
	// show at head and foot (NotesHeadersFootersContainer). [MS-PPT]
	// makes the record optional and says nothing of what holds without
	// it; then nothing says the notes master's header and footer are
	// not shown, and they are given as shown, as go-fast-ooxml gives
	// them where a .pptx notes master has no p:hf (whose attributes are
	// all true by default).
	notesHFSaid bool
	fonts       []string              // the names of the fonts, by number
	masters     map[uint32]*master    // what each master gives its slides, by its number; 0 is the first
	outline9    map[outlineKey][]auto // the automatic numbers of the outline's texts
	paperHeight float64               // of a notes page, in points; 0 where not said
	paperWidth  float64               // of a notes page, in points; 0 where not said
	notesMaster []item                // what the notes master puts on every notes page, in its order
	handout     []item                // what the handout master puts on every handout, in its order
	notesOnly   map[uint32]bool       // the storages of charts and equations shown on notes pages and on no slide
	media       map[uint32]bool       // the numbers shapes name sounds and videos by
	// mediaKind is the kind each sound or video of the list of objects
	// is counted as in input.unread_content (sounds, videos), by its
	// number; one shown on notes pages and on no slide is counted there
	// instead (findNotesOnly).
	mediaKind map[uint32]string

	// What was asked of the embedded objects for the pictures that show
	// them (childOf, reads).
	objMu        sync.Mutex
	children     map[uint32]int
	childrenOver bool
	objReads     map[uint32]objectRead
}

// directory follows the edits from the last back to the first: each
// names the persist directory of what it changed, and the last to name
// an object has it as it now is ([MS-PPT] 2.1.2). It returns the number
// of the document's object, and of the object that holds what an
// encrypted presentation says of its encryption, or 0.
func (d *Deck) directory(at uint32) (doc, session uint32) {
	if edit, ok := d.rec(at); at == 0 || !ok || edit.Type != rtUserEditAtom {
		// The Current User stream does not lead to an edit: the last
		// edit the stream holds is used.
		at = 0
		for b := d.data; ; {
			r, rest, ok := officeart.Next(b)
			if !ok {
				break
			}
			if r.Type == rtUserEditAtom {
				at = uint32(len(d.data) - len(b))
			}
			b = rest
		}
		d.found = at != 0
	}
	seen := map[uint32]bool{}
	for n := 0; at != 0 && n < maxEdits && !seen[at]; n++ {
		seen[at] = true
		edit, ok := d.rec(at)
		if !ok || edit.Type != rtUserEditAtom || len(edit.Body) < 20 {
			d.damaged = append(d.damaged, "the chain of edits")
			break
		}
		if doc == 0 {
			doc = le.Uint32(edit.Body[16:])
			if len(edit.Body) >= 32 {
				session = le.Uint32(edit.Body[28:])
			}
		}
		if dir, ok := d.rec(le.Uint32(edit.Body[12:])); ok && dir.Type == rtPersistDirectory {
			b := dir.Body
			for len(b) >= 4 {
				head := le.Uint32(b)
				id, count := head&0xFFFFF, int(head>>20)
				b = b[4:]
				for k := 0; k < count && len(b) >= 4; k, b = k+1, b[4:] {
					if _, later := d.persist[id+uint32(k)]; !later && len(d.persist) < maxPersist {
						d.persist[id+uint32(k)] = le.Uint32(b)
					}
				}
			}
		} else {
			d.damaged = append(d.damaged, "a persist directory")
		}
		at = le.Uint32(edit.Body[8:])
	}
	return doc, session
}

// Decrypt decrypts in place the objects of an encrypted presentation and
// its stream of pictures ([MS-PPT] 2.3.7): each object, its header with
// it, with the key of its number; of a picture each field on its own
// with the first key. open is given what the presentation says of its
// encryption, and returns the key or why there is none.
func Decrypt(data, pictures []byte, currentEdit uint32, open func(header []byte) (*crypt.Key, error)) error {
	d := &Deck{data: data, persist: map[uint32]uint32{}}
	_, session := d.directory(currentEdit)
	info, ok := d.object(session)
	if !ok || session == 0 || info.Type != rtCryptSession {
		return crypt.ErrHeader
	}
	key, err := open(info.Body)
	if err != nil {
		return err
	}
	// The objects in the order of their places: an object ends where the
	// next begins at the latest, so that what is decrypted is no more
	// than the stream holds, whatever the lengths in it say.
	type object struct{ at, id uint32 }
	objects := make([]object, 0, len(d.persist))
	for id, at := range d.persist {
		if id != session && int64(at)+8 <= int64(len(data)) {
			objects = append(objects, object{at, id})
		}
	}
	sort.Slice(objects, func(i, j int) bool {
		if objects[i].at != objects[j].at {
			return objects[i].at < objects[j].at
		}
		return objects[i].id < objects[j].id
	})
	for i, o := range objects {
		if i > 0 && objects[i-1].at == o.at {
			continue // named twice
		}
		end := int64(len(data))
		if i+1 < len(objects) && objects[i+1].at > o.at {
			end = int64(objects[i+1].at)
		}
		if int64(o.at)+8 > end {
			continue
		}
		c := key.Block(data[o.at:o.at+8], o.id)
		size := int64(le.Uint32(data[o.at+4:]))
		body := data[o.at+8 : min(int64(o.at)+8+size, end)]
		c.XORKeyStream(body, body)
	}
	// The pictures: a record's header, the identifiers of the picture,
	// what is said of a metafile or the one byte before another kind of
	// picture, and the picture, each encrypted from the start of the
	// first key's run.
	for b := pictures; len(b) >= 8; {
		key.Block(b[:8], 0)
		inst, typ, size := le.Uint16(b)>>4, le.Uint16(b[2:]), int64(le.Uint32(b[4:]))
		body := b[8:min(8+size, int64(len(b)))]
		b = b[8+len(body):]
		field := func(n int) {
			n = min(n, len(body))
			key.Block(body[:n], 0)
			body = body[n:]
		}
		field(16)
		if inst&1 != 0 {
			field(16) // a second identifier
		}
		if typ >= 0xF01A && typ <= 0xF01C {
			field(34)
		} else {
			field(1)
		}
		field(len(body))
	}
	return nil
}

// rec reads the record at offset at of the stream.
func (d *Deck) rec(at uint32) (officeart.Rec, bool) {
	if int64(at)+8 > int64(len(d.data)) {
		return officeart.Rec{}, false
	}
	r, _, ok := officeart.Next(d.data[at:])
	return r, ok
}

// object reads the record of the object with the given persist number.
func (d *Deck) object(id uint32) (officeart.Rec, bool) {
	at, ok := d.persist[id]
	if !ok {
		return officeart.Rec{}, false
	}
	return d.rec(at)
}

// Open reads what the slides of the presentation share: which objects
// the file now holds, the list of slides, the size of a slide and the
// store of pictures. It does not fail: a presentation whose structure
// cannot be read has one part that says so.
func Open(data []byte, opts *gofastcore.Options, cfg Config) *Deck {
	d := &Deck{data: data, opts: opts, cfg: cfg, persist: map[uint32]uint32{}, notes: map[uint32]uint32{}, links: map[uint32]string{}, byRef: map[uint32]uint32{}, graphs: map[uint32]bool{}, equations: map[uint32]bool{}, unread: map[string]int{}, first: 1, outline9: map[outlineKey][]auto{}}
	doc, _ := d.directory(cfg.CurrentEdit)
	root, ok := d.object(doc)
	if !ok || root.Type != rtDocument {
		d.damaged = append(d.damaged, "the document")
		return d
	}
	// The document: the size of a slide, the lists of slides and of notes
	// pages with the texts of each, the pictures, the embedded objects.
	d.masters = map[uint32]*master{}
	notesMaster := uint32(0) // the persist number of the notes master
	handout := uint32(0)     // and of the handout master
	env := map[int][]paraStyle{}
	envAtoms := map[int][]byte{}
	b := root.Body
	for {
		r, rest, ok := officeart.Next(b)
		if !ok {
			break
		}
		b = rest
		switch r.Type {
		case rtDocumentAtom:
			// The size of a slide, in units of 576 to the inch.
			if len(r.Body) >= 8 {
				d.width = float64(int32(le.Uint32(r.Body))) / 8
				d.height = float64(int32(le.Uint32(r.Body[4:]))) / 8
				if d.width <= 0 || d.height <= 0 {
					d.width, d.height = 0, 0 // no size that a slide can have
				}
			}
			if len(r.Body) >= 16 {
				// The size of a notes page.
				if h := float64(int32(le.Uint32(r.Body[12:]))) / 8; h > 0 {
					d.paperHeight = h
				}
				if w := float64(int32(le.Uint32(r.Body[8:]))) / 8; w > 0 && d.paperHeight > 0 {
					d.paperWidth = w
				}
			}
			if len(r.Body) >= 28 {
				notesMaster = le.Uint32(r.Body[24:])
			}
			if len(r.Body) >= 32 {
				handout = le.Uint32(r.Body[28:]) // handoutMasterPersistIdRef
			}
			if len(r.Body) >= 38 {
				d.first, d.omitTitle = int(le.Uint16(r.Body[32:])), r.Body[37] != 0
			}
		case rtHeadersFooters:
			switch r.Inst {
			case 3:
				d.slideHF = readHeadFoot(r)
			case 4:
				d.notesHF, d.notesHFSaid = readHeadFoot(r), true
			}
		case rtSlideListWithText:
			d.slideList(r)
		case rtEnvironment:
			// The fonts, and the styles of text that is in no placeholder.
			officeart.Walk(r.Body, func(c officeart.Rec, depth int) bool {
				switch c.Type {
				case rtFontEntityAtom:
					if len(c.Body) >= 64 && len(d.fonts) < 1<<12 {
						name := wide(c.Body[:64])
						for i, ch := range name {
							if ch == 0 {
								name = name[:i]
								break
							}
						}
						for len(d.fonts) <= int(c.Inst) && len(d.fonts) < 1<<12 {
							d.fonts = append(d.fonts, "")
						}
						if int(c.Inst) < len(d.fonts) {
							d.fonts[c.Inst] = name
						}
					}
				case rtTxMasterStyleAtom:
					envAtoms[int(c.Inst)] = c.Body
				}
				return true
			})
		case rtProgTags, rtList:
			// What PowerPoint 2000 added, which the list of what the
			// document holds besides its slides keeps: the automatic
			// numbers of the texts of the outline, by slide and kind of
			// text.
			binaryTags(r.Body, func(t officeart.Rec) {
				if t.Type != rtOutlineTextProps9 {
					return
				}
				b := t.Body
				var key outlineKey
				for {
					c, rest, ok := officeart.Next(b)
					if !ok {
						break
					}
					switch {
					case c.Type == rtOutlineTextHeader9 && len(c.Body) >= 8:
						key = outlineKey{le.Uint32(c.Body), int(int32(le.Uint32(c.Body[4:])))}
					case c.Type == rtStyleTextProp9 && len(d.outline9) < 1<<16:
						d.outline9[key] = autos(c.Body)
					}
					b = rest
				}
			})
		case rtSoundCollection:
			// The sounds the file holds, which shapes and the passing
			// from slide to slide play: not read.
			officeart.Walk(r.Body, func(c officeart.Rec, _ int) bool {
				if c.Type == rtSound {
					d.unread[unit.UnreadClips]++
				}
				return true
			})
		case rtPPDrawingGroup:
			var past int
			d.store, past = officeart.Store(r.Body, warn.MaxPictures)
			d.docLost.Add(warn.CapPictures, int64(past))
		case rtExObjList:
			// Embedded objects: each names the storage that holds it.
			kind := "" // what the object being read is counted as
			officeart.Walk(r.Body, func(c officeart.Rec, depth int) bool {
				if depth == 0 {
					// An object of the list.
					switch c.Type {
					case rtExAviMovie, rtExMCIMovie:
						kind = unit.UnreadClips
					case rtExMIDIAudio, rtExCDAudio, rtExWAVAudioLink:
						kind = unit.UnreadClips
					default:
						kind = ""
					}
					if c.Type == rtExControl {
						// An ActiveX control ([MS-PPT] 2.10.2: an
						// ExObjListSubContainer of type
						// RT_ExternalOleControl, an ExControlContainer,
						// 2.10.10): active content, as
						// go-fast-ooxml and go-fast-rtf count one. Its
						// ExOleObjAtom names the storage of its state,
						// handed on as any embedded object's.
						d.controls++
					}
				}
				if c.Type == rtExOleObjAtom && len(c.Body) >= 24 && len(d.objects) < warn.MaxObjects {
					// An embedded object: the number shapes name it by,
					// what made it, and the storage that holds it. A
					// Microsoft Graph chart and an equation are read with
					// the slide that shows them.
					at := le.Uint32(c.Body[16:])
					d.objects = append(d.objects, at)
					d.byRef[le.Uint32(c.Body[8:])] = at
					if le.Uint32(c.Body) == 4 { // drawAspect: DVASPECT_ICON
						if d.icons == nil {
							d.icons = map[uint32]bool{}
						}
						d.icons[at] = true
					}
					if le.Uint32(c.Body[12:]) == 4 && cfg.Chart != nil {
						d.graphs[at] = true
					}
					if le.Uint32(c.Body[12:]) == 6 && cfg.Equation != nil {
						d.equations[at] = true
					}
				}
				// Videos, and sounds kept outside the file or played from
				// a disc: not read. The number shapes name each by.
				if c.Type == rtExMediaAtom && len(c.Body) >= 4 && len(d.media) < warn.MaxObjects {
					if d.media == nil {
						d.media = map[uint32]bool{}
					}
					d.media[le.Uint32(c.Body)] = true
					if kind != "" {
						if d.mediaKind == nil {
							d.mediaKind = map[uint32]string{}
						}
						d.mediaKind[le.Uint32(c.Body)] = kind
					}
				}
				switch c.Type {
				case rtExAviMovie, rtExMCIMovie:
					d.unread[unit.UnreadClips]++
				case rtExMIDIAudio, rtExCDAudio, rtExWAVAudioLink:
					d.unread[unit.UnreadClips]++
				}
				if c.Type == rtExHyperlink && len(d.links) < 1<<16 {
					// A link: its number, and where it leads.
					id, target, ok := uint32(0), "", false
					officeart.Walk(c.Body, func(h officeart.Rec, _ int) bool {
						switch {
						case h.Type == rtExHyperlinkAtom && len(h.Body) >= 4:
							id, ok = le.Uint32(h.Body), true
						case h.Type == rtCString && h.Inst == 1:
							target = wide(h.Body)
						case h.Type == rtCString && h.Inst == 0 && target == "":
							target = wide(h.Body)
						}
						return true
					})
					if target = clean.Address(target); ok && target != "" {
						d.links[id] = target
					}
					return false
				}
				return true
			})
		case rtVbaInfo:
			officeart.Walk(r.Body, func(c officeart.Rec, depth int) bool {
				if c.Type == rtVbaInfoAtom && len(c.Body) >= 4 {
					d.vba = le.Uint32(c.Body)
				}
				return true
			})
		}
	}
	applyStyles(env, envAtoms)
	d.symbols = make([]symbol.Font, len(d.fonts))
	for i, name := range d.fonts {
		d.symbols[i] = symbol.ByName(name)
	}
	// The masters: the master each follows, and the name each has where
	// a master no slide follows is asked for (Options.UnusedMasters).
	unusedToo := d.opts != nil && d.opts.UnusedMasters
	ms := make([]*master, len(d.masterRefs))
	for i, ref := range d.masterRefs {
		m := &master{styles: map[int][]paraStyle{}, has: map[same]bool{}, ref: i}
		ms[i] = m
		if obj, ok := d.object(ref.persist); ok {
			var names [4]string
			var counts [4]clean.Counts
			officeart.Walk(obj.Body, func(c officeart.Rec, depth int) bool {
				if unusedToo && c.Type == rtCString && depth == 0 && c.Inst < 4 && names[c.Inst] == "" {
					names[c.Inst], counts[c.Inst] = clean.StringCounts([]byte(wide(c.Body)), clean.Trim)
				}
				if c.Type == rtSlideAtom && len(c.Body) >= 22 {
					// A title master follows a master.
					if id := le.Uint32(c.Body[12:]); id != 0 {
						m.parent = d.masters[id]
					}
					m.follow = le.Uint16(c.Body[20:])&1 != 0
				}
				return depth == 0 && c.Type != rtPPDrawing
			})
			m.name, m.nameCounts = masterName(obj.Type, names, counts)
		}
		d.masters[ref.id] = m
		if i == 0 {
			d.masters[0] = m
		}
	}
	// The styles each gives the kinds of text, over those of the
	// presentation or of the master it follows, and what it puts on every
	// slide. A master no slide follows is read only when
	// Options.UnusedMasters asks for it (for the stored part,
	// storedMasters); otherwise its shapes are not read, and nothing of
	// them is given or counted.
	used := d.usedMasters()
	for i, ref := range d.masterRefs {
		m := ms[i]
		obj, ok := d.object(ref.persist)
		from := env
		if m.parent != nil {
			from = m.parent.styles
		}
		for kind, v := range from {
			m.styles[kind] = v
		}
		if ok {
			atoms := map[int][]byte{}
			b := obj.Body
			for {
				c, rest, ok := officeart.Next(b)
				if !ok {
					break
				}
				if c.Type == rtTxMasterStyleAtom {
					atoms[int(c.Inst)] = c.Body
				}
				b = rest
			}
			applyStyles(m.styles, atoms)
			if !used[m] && !unusedToo {
				continue
			}
			// Its shapes: the text, the pictures and the tables of its
			// own, which every slide that follows it shows, and the
			// places of the date, the footer and the number of a slide.
			r := &slideReader{d: d, ref: &d.masterRefs[i], styles: m.styles, inMaster: true}
			// A master that holds the same thing twice in the same place
			// shows it once.
			for _, it := range r.shapes(drawingOf(obj)) {
				switch {
				case it.placeholder == phMasterDate || it.placeholder == phMasterNumber || it.placeholder == phMasterFooter:
					if key := sameAs(&it); !m.has[key] {
						if len(m.foot) >= maxFoot {
							d.docLost.Add(warn.CapMasterPlaces, 1)
							break
						}
						m.has[key] = true
						m.foot = append(m.foot, it)
					}
				case it.placeholder < 0 && (len(it.paras) > 0 || it.blip > 0 || it.fields || it.rows != nil):
					if key := sameAs(&it); !m.has[key] {
						m.has[key] = true
						m.static = append(m.static, it)
					}
				}
			}
			d.linked += r.linked
			d.programs += r.programs
			d.unreadTargets(r.targets)
			// What its actions would run: those of its shapes on the
			// slides that show them, those of its placeholders, which no
			// slide shows, in the stored part.
			for _, a := range r.actions {
				switch a.placeholder {
				case -1:
					m.acts = append(m.acts, a)
				case phMasterDate, phMasterNumber, phMasterFooter:
					if m.footActs == nil {
						m.footActs = map[int][]actionBlock{}
					}
					m.footActs[a.placeholder] = append(m.footActs[a.placeholder], a)
				default:
					d.giveAction(a)
				}
			}
			// What the bounds left out of a master is the presentation's.
			d.docLost.Merge(&r.lost)
		}
	}
	if d.masters[0] == nil {
		d.masters[0] = &master{styles: env}
	}
	for _, m := range d.masters {
		d.countBlocks(m)
	}
	if unusedToo {
		d.unusedMasters(ms, used)
	}
	if len(d.notes) > 0 {
		d.readNotesMaster(notesMaster)
		d.findNotesOnly(notesMaster)
	}
	d.handout = d.readPaper(handout, rtHandout)
	return d
}

// readNotesMaster reads what the notes master puts on every notes page:
// its header and footer, and text and tables of its own. Not read: the
// frames the notes pages fill in (the picture of the slide, the notes),
// the date and the page's number, which Office works out when it prints,
// and its pictures and objects, as go-fast-ooxml reads a notes master.
// Those are counted in input.unread_content by the kinds of a notes page
// ("picture in speaker notes"), once for the notes master.
func (d *Deck) readNotesMaster(persist uint32) {
	obj, ok := d.object(persist)
	if persist == 0 || !ok || obj.Type != rtNotes {
		return
	}
	r := &slideReader{d: d, ref: &slideRef{}, styles: d.masters[0].styles, hf: d.notesHF, onPaper: true, inMaster: true}
	for _, it := range r.shapes(drawingOf(obj)) {
		switch it.placeholder {
		case phMasterDate, phMasterNumber, phNotesSlideImage, phMasterNotesSlideImage, phMasterHeader, phMasterFooter:
			// As on a notes page: what Office fills in when it prints,
			// the picture of the slide, the header and footer.
		default:
			if kind := d.unreadKind(&it); kind != "" {
				d.unread[kind]++
			}
		}
		switch {
		case it.placeholder == phMasterHeader || it.placeholder == phMasterFooter:
		case it.placeholder >= 0:
			continue
		case it.rows == nil && len(it.paras) == 0 && !it.fields:
			continue
		}
		d.notesMaster = append(d.notesMaster, it)
	}
	// Its pictures linked to files outside are the presentation's, as
	// those of a master are.
	d.linked += r.linked
	d.programs += r.programs
	d.unreadTargets(r.targets)
	d.notesActs = d.paperActs(r)
	d.docLost.Merge(&r.lost)
}

// readPaper reads what the handout master (a container of type typ at
// persist) puts on every handout: its header and footer and text and
// tables of its own, as go-fast-ooxml reads a .pptx handout master; not
// the date and the page's number, nor the frames of the slides it
// prints. Its pictures and objects are not counted, as there.
func (d *Deck) readPaper(persist uint32, typ uint16) []item {
	obj, ok := d.object(persist)
	if persist == 0 || !ok || obj.Type != typ {
		return nil
	}
	r := &slideReader{d: d, ref: &slideRef{}, styles: d.masters[0].styles, hf: d.notesHF, onPaper: true, inMaster: true}
	var out []item
	for _, it := range r.shapes(drawingOf(obj)) {
		switch {
		case it.placeholder == phMasterHeader || it.placeholder == phMasterFooter:
		case it.placeholder >= 0:
			continue
		case it.rows == nil && len(it.paras) == 0 && !it.fields:
			continue
		}
		out = append(out, it)
	}
	d.linked += r.linked
	d.programs += r.programs
	d.unreadTargets(r.targets)
	d.handoutActs = d.paperActs(r)
	d.docLost.Merge(&r.lost)
	return out
}

// paperActs returns what the actions of the notes master or the handout
// master (read by r) would run that is given with what it puts on a page:
// those of its header, its footer and its shapes of its own. Those of its
// other placeholders, which no page shows, are given in the stored part.
func (d *Deck) paperActs(r *slideReader) []actionBlock {
	var out []actionBlock
	for _, a := range r.actions {
		switch a.placeholder {
		case -1, phMasterHeader, phMasterFooter:
			out = append(out, a)
		default:
			d.giveAction(a)
		}
	}
	return out
}

// unreadKind names what a shape of a notes page shows that is not read,
// as go-fast-ooxml names it: a sound or a video, a Microsoft Graph chart,
// another embedded object (an equation among them), or a picture. It is
// empty for a shape that shows none of them.
func (d *Deck) unreadKind(it *item) string {
	switch {
	case it.media:
		return unit.UnreadNotesMedia
	case it.object != 0 && d.graphs[it.object]:
		return unit.UnreadNotesCharts
	case it.object != 0:
		return unit.UnreadNotesObjects
	case it.blip > 0:
		return unit.UnreadNotesPictures
	}
	return ""
}

// findNotesOnly finds the charts and equations that notes pages or the
// notes master (persist) show and no slide or master does. Those are not read anywhere, and so are listed
// with the embedded files as any other object is. It finds the sounds and
// videos of the list of objects that notes pages show and no slide or
// master does, too: each is counted where it is shown, as an "audio or
// video clip in speaker notes", and so is not counted again among the
// sounds and videos of the list, as go-fast-ooxml counts a clip once
// where it is shown. One shown nowhere is counted with the list.
func (d *Deck) findNotesOnly(master uint32) {
	if len(d.graphs) == 0 && len(d.equations) == 0 && len(d.mediaKind) == 0 {
		return
	}
	// The objects are named by their storages, the clips by their
	// numbers: those are kept apart.
	type key struct {
		id    uint32
		media bool
	}
	// media says the clips are looked for too: on the slides and masters,
	// and on the notes pages of the slides (one no slide names is never
	// read, and what it shows is counted nowhere).
	shown := func(persist uint32, typ uint16, into map[key]bool, media bool) {
		obj, ok := d.object(persist)
		if !ok || obj.Type != typ {
			return
		}
		officeart.Walk(drawingOf(obj), func(c officeart.Rec, _ int) bool {
			if c.Type == rtExObjRefAtom && len(c.Body) >= 4 {
				id := le.Uint32(c.Body)
				if at, ok := d.byRef[id]; ok && (d.graphs[at] || d.equations[at]) {
					into[key{at, false}] = true
				}
				if media && d.mediaKind[id] != "" {
					into[key{id, true}] = true
				}
			}
			return true
		})
	}
	ofSlides := map[uint32]bool{} // the notes pages slides name, by persist number
	for _, ref := range d.slides {
		obj, ok := d.object(ref.persist)
		if !ok || obj.Type != rtSlide {
			continue
		}
		for b := obj.Body; ; {
			r, rest, ok := officeart.Next(b)
			if !ok {
				break
			}
			if r.Type == rtSlideAtom {
				if len(r.Body) >= 20 && le.Uint32(r.Body[16:]) != 0 {
					if at, ok := d.notes[le.Uint32(r.Body[16:])]; ok {
						ofSlides[at] = true
					}
				}
				break
			}
			b = rest
		}
	}
	onNotes, onSlides := map[key]bool{}, map[key]bool{}
	for _, at := range d.notes {
		shown(at, rtNotes, onNotes, ofSlides[at])
	}
	if master != 0 {
		shown(master, rtNotes, onNotes, true)
	}
	if len(onNotes) == 0 {
		return
	}
	for _, ref := range d.slides {
		shown(ref.persist, rtSlide, onSlides, true)
	}
	for _, ref := range d.masterRefs {
		if obj, ok := d.object(ref.persist); ok {
			shown(ref.persist, obj.Type, onSlides, true)
		}
	}
	for k := range onNotes {
		switch {
		case onSlides[k]:
		case k.media:
			kind := d.mediaKind[k.id]
			if d.unread[kind]--; d.unread[kind] <= 0 {
				delete(d.unread, kind)
			}
		default:
			if d.notesOnly == nil {
				d.notesOnly = map[uint32]bool{}
			}
			d.notesOnly[k.id] = true
		}
	}
}

// applyStyles reads the styles a master gives the kinds of text over
// those it has from what it follows: first the kinds that stand alone,
// then those that follow another kind.
func applyStyles(styles map[int][]paraStyle, atoms map[int][]byte) {
	for kind := 0; kind < 5; kind++ {
		if b, ok := atoms[kind]; ok {
			styles[kind] = masterStyles(b, kind, nil)
		}
	}
	for kind, b := range atoms {
		switch kind {
		case textCenterBody, textHalfBody, textQuarterBody:
			styles[kind] = masterStyles(b, kind, styles[textBody])
		case textCenterTitle:
			styles[kind] = masterStyles(b, kind, styles[textTitle])
		}
	}
}

// master is what a master gives the slides that follow it.
type master struct {
	styles map[int][]paraStyle // of the kinds of text
	static []item              // the text, the pictures and the tables of its own
	foot   []item              // the places of the date, the footer and the slide's number
	parent *master             // the master a title master follows
	name   string              // the name its record gives it (masterName)
	// nameCounts is what cleaning counted in the name.
	nameCounts clean.Counts
	ref        int           // its place in the list of masters (Deck.masterRefs)
	follow     bool          // it shows its parent's shapes too
	has        map[same]bool // what it holds, for telling a repeat
	// acts is what the actions of its shapes of its own would run, given
	// on every slide that follows it; footActs, those of the places of
	// the date, the footer and the slide's number, by kind, given where
	// those are.
	acts     []actionBlock
	footActs map[int][]actionBlock
	// blocks is the most blocks its text, pictures and tables of its
	// own and those of the masters it follows give a slide: [1] a slide
	// that shows its master's shapes, [0] one that does not; actBlocks,
	// what the actions of those shapes would run (Deck.countBlocks).
	blocks    [2]int
	actBlocks int
}

// outlineKey names a text of the outline: the slide's number and the
// kind of text.
type outlineKey struct {
	slide uint32
	kind  int
}

// auto is what the extension of PowerPoint 2000 says of the paragraphs
// of a run of text: whether they are numbered, how, and from what.
type auto struct {
	on     bool
	scheme int
	start  int
}

// autos reads a StyleTextProp9Atom ([MS-PPT] 2.9.67): for each run of
// the text that names it, the automatic numbering of its paragraphs.
func autos(b []byte) []auto {
	var out []auto
	u16 := func() int {
		if len(b) < 2 {
			b = nil
			return 0
		}
		v := int(le.Uint16(b))
		b = b[2:]
		return v
	}
	u32 := func() uint32 {
		if len(b) < 4 {
			b = nil
			return 0
		}
		v := le.Uint32(b)
		b = b[4:]
		return v
	}
	for len(b) >= 12 && len(out) < 16 {
		a := auto{scheme: 3, start: 1}
		mask := u32()
		if mask&0x800000 != 0 {
			u16() // the picture of the bullet
		}
		if mask&0x2000000 != 0 {
			a.on = u16() != 0
		}
		if mask&0x1000000 != 0 {
			a.scheme, a.start = u16(), u16()
		}
		// The properties of the characters and of the language follow,
		// each a mask and what it says is there.
		for k := 0; k < 2; k++ {
			mask := u32()
			for _, f := range []struct {
				bit  uint32
				size int
			}{{0x1, 2}, {0x2, 2}, {0x4, 2}, {0x40, 2}, {0x20, 4}, {0x100000, 4}} {
				if mask&f.bit != 0 && len(b) >= f.size {
					b = b[f.size:]
				} else if mask&f.bit != 0 {
					b = nil
				}
			}
			if mask&0x200 != 0 {
				n := int(u32())
				if n < 0 || 4*n > len(b) {
					b = nil
				} else {
					b = b[4*n:]
				}
			}
		}
		out = append(out, a)
	}
	return out
}

// binaryTags calls fn for each record in the data of the binary tags
// among recs, which programs later than PowerPoint 97 keep what they
// added in ([MS-PPT] 2.3.4).
func binaryTags(recs []byte, fn func(officeart.Rec)) {
	officeart.Walk(recs, func(c officeart.Rec, _ int) bool {
		if c.Type == rtBinaryTagData {
			b := c.Body
			for {
				r, rest, ok := officeart.Next(b)
				if !ok {
					break
				}
				fn(r)
				b = rest
			}
		}
		return true
	})
}

// symbol returns the symbol font the font with the given number is, or
// none.
func (d *Deck) symbol(font int) symbol.Font {
	if font < 0 || font >= len(d.symbols) {
		return symbol.None
	}
	return d.symbols[font]
}

// slideList reads a list of slides, of masters or of notes pages: for
// each, the object that holds it, and after it the texts the outline
// keeps for it.
func (d *Deck) slideList(list officeart.Rec) {
	b := list.Body
	var cur *slideRef
	var from []byte // what follows the slide's entry
	end := func(rest []byte) {
		if cur != nil {
			cur.outline = from[:len(from)-len(rest)]
		}
	}
	for {
		r, rest, ok := officeart.Next(b)
		if !ok {
			break
		}
		if r.Type == rtSlidePersistAtom && len(r.Body) >= 16 {
			end(b)
			cur = nil
			ref := slideRef{persist: le.Uint32(r.Body), id: le.Uint32(r.Body[12:])}
			switch list.Inst {
			case 0: // the slides
				if len(d.slides) < warn.MaxSlides {
					d.slides = append(d.slides, ref)
					cur, from = &d.slides[len(d.slides)-1], rest
				} else {
					d.docLost.Add(warn.CapSlides, 1)
				}
			case 1: // the masters
				if len(d.masterRefs) < 1<<10 {
					d.masterRefs = append(d.masterRefs, ref)
				}
			case 2: // the notes pages
				d.notes[ref.id] = ref.persist
			}
		}
		b = rest
	}
	end(b)
}

// maxExpect bounds the room made beforehand for an object that says how
// large it is: a record can say anything.
const maxExpect = 64 << 20

// storage returns the compound file an ExOleObjStg record holds, which
// is kept compressed where the record's instance says so. limit bounds
// what it may expand to; ok is false where it is over, or cannot be read,
// and over says it is over.
func (d *Deck) storage(id uint32, limit int64) (data []byte, compressed, ok, over bool) {
	r, found := d.object(id)
	if !found || r.Type != rtExOleObjStg {
		return nil, false, false, false
	}
	if r.Inst != 1 {
		return r.Body, false, true, false // as it is in the stream: nothing is expanded
	}
	if len(r.Body) < 4 {
		return nil, true, false, false
	}
	body := r.Body[4:]
	if !zlibHeader(body) {
		return nil, true, false, false
	}
	if limit < 0 {
		return nil, true, false, true
	}
	// Room for what the record says it expands to, where that is
	// within the limit, so that the bytes are not copied as they grow.
	// The limit is what is left of a budget, which may be overdrawn.
	// One byte over the limit shows that there is more than the limit.
	room := min(int64(le.Uint32(r.Body)), limit, maxExpect)
	out, err := inflate.Zlib(make([]byte, 0, room+512), body, limit+1)
	if int64(len(out)) > limit {
		return nil, true, false, true
	}
	if err != nil && len(out) == 0 {
		return nil, true, false, false
	}
	return out, true, true, false
}

// zlibHeader reports whether b begins as a zlib stream that starts from
// no dictionary.
func zlibHeader(b []byte) bool {
	return len(b) >= 2 && b[0]&0x0f == 8 && b[0]>>4 <= 7 &&
		(uint(b[0])<<8|uint(b[1]))%31 == 0 && b[1]&0x20 == 0
}

// Len returns the number of parts: the slides, one part for a
// presentation with none, and the stored part if there is one.
func (d *Deck) Len() int {
	if i := d.Stored(); i >= 0 {
		return i + 1
	}
	return max(len(d.slides), 1)
}

// Stored returns the index of the stored part, or -1.
func (d *Deck) Stored() int {
	if !d.cfg.HasStored && d.vba == 0 && len(d.actions) == 0 && len(d.unused) == 0 {
		return -1
	}
	return max(len(d.slides), 1)
}

// Weight returns what the slide with the given index weighs for the
// reading of several at a time: the bytes of its records. The shapes of
// a slide take several times that in memory while it is read.
func (d *Deck) Weight(index int) int64 {
	if index < 0 || index >= len(d.slides) {
		return 0
	}
	slide, ok := d.object(d.slides[index].persist)
	if !ok {
		return 0
	}
	return int64(len(slide.Body)) + 8
}

// Noun names the parts of a presentation.
func (d *Deck) Noun() string { return "slides" }

// Begin starts a pass over the presentation.
func (d *Deck) Begin() {}

// Limited reports whether a limit cut short what the slides share.
func (d *Deck) Limited() bool { return false }

// Macros reports whether the presentation holds a VBA project.
func (d *Deck) Macros() bool { return d.vba != 0 }

// Controls returns the number of the presentation's ActiveX controls:
// the ExControlContainer records of its list of objects.
func (d *Deck) Controls() int { return d.controls }

// unreadTargets counts n actions of a master or of the notes or handout
// master whose targets are not text: once, as their actions are.
func (d *Deck) unreadTargets(n int) {
	if n > 0 {
		if d.unread == nil {
			d.unread = map[string]int{}
		}
		d.unread[unit.UnreadActions] += n
	}
}

// masterName is the name a master's record gives it: its
// SlideNameAtom (a CString of instance 3), or else, for a master
// (MainMasterContainer), the name of the design it holds (instance 2),
// which PowerPoint gives a master as its name. A title master has only
// the first.
func masterName(typ uint16, names [4]string, counts [4]clean.Counts) (string, clean.Counts) {
	if names[3] != "" || typ != rtMainMaster {
		return names[3], counts[3]
	}
	return names[2], counts[2]
}

// usedMasters returns the masters a slide follows: the master its atom
// names (the first where it names none the presentation has), and a
// title master's master.
func (d *Deck) usedMasters() map[*master]bool {
	used := map[*master]bool{}
	for _, ref := range d.slides {
		id := uint32(0)
		if obj, ok := d.object(ref.persist); ok && obj.Type == rtSlide {
			officeart.Walk(obj.Body, func(c officeart.Rec, depth int) bool {
				if c.Type == rtSlideAtom && len(c.Body) >= 16 {
					id = le.Uint32(c.Body[12:])
				}
				return depth == 0 && c.Type != rtPPDrawing
			})
		}
		m := d.masters[id]
		if m == nil {
			m = d.masters[0]
		}
		for ; m != nil && !used[m]; m = m.parent {
			used[m] = true
		}
	}
	return used
}

// unusedMasters finds the masters no slide follows (Deck.unused), with
// Options.UnusedMasters: their text, pictures and tables and what the
// actions of their shapes would run are in the stored part
// (storedMasters), as no slide shows them. ms are the masters in the
// order the presentation lists them; used is what usedMasters returned.
func (d *Deck) unusedMasters(ms []*master, used map[*master]bool) {
	for _, m := range ms {
		if used[m] {
			continue
		}
		if len(m.static) > 0 || len(m.acts) > 0 || len(m.footActs) > 0 {
			d.unused = append(d.unused, m)
		}
	}
}

// giveAction keeps what an action of a placeholder of a master, or of
// the notes or handout master, would run, for the stored part: no slide
// or page shows the placeholder (a slide's own takes after its text and
// look, not its actions), as go-fast-ooxml gives a .pptx file's. A block
// for each record of an action, each record once.
func (d *Deck) giveAction(b actionBlock) {
	if b.Loc.Length == 0 || !slices.ContainsFunc(d.actions, func(a actionBlock) bool { return a.Loc == b.Loc }) {
		d.actions = append(d.actions, b)
	}
}

// recordLoc returns where the record rec is in the PowerPoint Document
// stream (Config.Stream): its header and body, as bytes of the stream.
// A record not read from the stream gets no place.
func (d *Deck) recordLoc(rec officeart.Rec) gofastcore.Location {
	at := cap(d.data) - cap(rec.Body) - 8
	if len(rec.Body) == 0 || at < 0 || at+8 >= len(d.data) || &d.data[at+8] != &rec.Body[0] {
		return gofastcore.Location{}
	}
	return gofastcore.Location{Path: d.cfg.Stream, Offset: int64(at), Length: int64(8 + len(rec.Body))}
}

// recordPlace returns where the record rec is in the stream, as
// recordLoc does, in the few bytes an item keeps.
func (d *Deck) recordPlace(rec officeart.Rec) recPlace {
	loc := d.recordLoc(rec)
	return recPlace{loc.Offset, loc.Length}
}

// extendLoc extends loc, the place of an action's record, to the end of
// rec, a record of the same link after it in the stream: the place of a
// link written in several runs runs from the first run's action to the
// last's.
func (d *Deck) extendLoc(loc *gofastcore.Location, rec officeart.Rec) {
	next := d.recordLoc(rec)
	if loc.Length == 0 || next.Length == 0 || next.Path != loc.Path || next.Offset < loc.Offset {
		return
	}
	loc.Length = max(loc.Length, next.Offset+next.Length-loc.Offset)
}

// Summary turns what was found while the slides were read into warnings
// about the document.
func (d *Deck) Summary(tallies []*unit.Tally) []gofastcore.Warning {
	out := d.docLost.Warnings()
	if d.found {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning,
			Message: "the Current User stream does not say where the last edit of the presentation is; the last edit in the PowerPoint Document stream is used"})
	}
	// The actions of the masters are counted once, as their linked
	// pictures are: a master is one place, however many slides show it.
	// What an action would run is read as text, but where its target is
	// not text (counted in input.unread_content as well).
	programs, notText := d.programs, d.unread[unit.UnreadActions]
	for _, t := range tallies {
		programs += t.Programs
		notText += t.Unread[unit.UnreadActions]
	}
	if programs > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Active: []gofastcore.Active{
			unit.Count(unit.ActiveActionStored, programs-notText), unit.Count(unit.ActiveActionNotText, notText)}})
	}
	if len(d.unread) > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{Unread: d.unread})
	}
	// The pictures of the masters are the presentation's, whichever
	// slides were read.
	if d.linked > 0 {
		tallies = append(tallies[:len(tallies):len(tallies)], &unit.Tally{External: d.linked})
	}
	return append(out, unit.Summarize(tallies, d.damaged)...)
}

// drawing returns the record of the drawing of Windows at the given place in
// Config.Drawings, without its body, and what reads that: a drawing is held
// only while it is read for a shape that shows it. The record is empty where
// another picture is there, or none.
func (d *Deck) drawing(offset uint32) (blip officeart.Rec, body func() []byte) {
	s := d.cfg.Drawings
	if s == nil {
		return officeart.Rec{}, nil
	}
	var head [8]byte
	if n, _ := s.ReadAt(head[:], int64(offset)); n < len(head) {
		return officeart.Rec{}, nil
	}
	if blip, _, _ = officeart.Next(head[:]); !officeart.IsDrawing(blip) {
		return officeart.Rec{}, nil
	}
	return blip, func() []byte {
		b := make([]byte, min(int64(le.Uint32(head[4:])), s.Size()-int64(offset)-8))
		n, _ := s.ReadAt(b, int64(offset)+8)
		return b[:n]
	}
}

// Object is an embedded object of a presentation, as a file: a compound
// file. Data holds it whole. Where it is only to be listed it may not
// have been expanded: then Data is nil and Peek reads it, expanding as
// much of it as is read, and Size is what it says it expands to. An
// object with neither could not be read, or is over what the document
// may expand.
type Object struct {
	ID   uint32
	Data []byte
	Peek io.ReaderAt
	Size int64
	// Damaged says it is kept compressed and does not expand: it is none
	// of the limits that left it unread.
	Damaged bool
}

// Objects returns the embedded objects of the presentation as files.
// Left out are those read elsewhere: the VBA project, Microsoft Graph
// charts, and equations that can be read, unless only notes pages show
// them (notes are text: what they show is not read). What they expand to is taken
// from the decode budget in ctx; an object over it is given with no
// bytes. With read false the objects are to be listed and not handed on,
// and a compressed one is expanded only as far as it is looked at.
func (d *Deck) Objects(ctx context.Context, read bool) (objects []Object, limited bool) {
	decoded := gofastcore.DecodeBudgetFrom(ctx)
	seen := map[uint32]bool{}
	list := append([]uint32(nil), d.objects...)
	sort.Slice(list, func(i, j int) bool { return list[i] < list[j] })
	for _, id := range list {
		// A chart or an equation that only notes pages show is read
		// nowhere: it is listed as any other object is.
		if seen[id] || id == d.vba || d.graphs[id] && !d.notesOnly[id] {
			continue
		}
		seen[id] = true
		equation := d.equations[id] && !d.notesOnly[id]
		left := int64(1) << 40
		if decoded != nil {
			left = decoded.Left()
		}
		if !read && !equation {
			o, compressed, ok, over := d.peek(id, left)
			switch {
			case ok && compressed && !decoded.Take(o.Size), over:
				limited = true
				o = Object{ID: id}
			case !ok:
				o = Object{ID: id, Damaged: compressed}
			}
			objects = append(objects, o)
			continue
		}
		data, compressed, ok, over := d.storage(id, left)
		damaged := false
		switch {
		case ok && compressed && !decoded.Take(int64(len(data))), over:
			limited = true
			data = nil
		case !ok:
			damaged = compressed
		}
		if data != nil && equation {
			// An equation that is read is on its slide, and no file.
			if _, _, ok := d.cfg.Equation(data); ok {
				continue
			}
		}
		objects = append(objects, Object{ID: id, Data: data, Size: int64(len(data)), Damaged: damaged})
	}
	return objects, limited
}

// childOf returns the number among the document's children, from 1, of the
// embedded object with the given ID: its place in what Objects gives, after
// those before them (Config.Children), or 0 for one that Objects leaves out.
// The equations have to be read for that, once, and what they expand to is
// taken from the decode budget in ctx; over says that it ran out.
func (d *Deck) childOf(ctx context.Context, id uint32) (n int, over bool) {
	d.objMu.Lock()
	defer d.objMu.Unlock()
	if d.children == nil {
		d.children = map[uint32]int{}
		decoded := gofastcore.DecodeBudgetFrom(ctx)
		n := d.cfg.Children
		for _, id := range slices.Compact(slices.Sorted(slices.Values(d.objects))) {
			if id == d.vba || d.graphs[id] && !d.notesOnly[id] {
				continue
			}
			if d.equations[id] && !d.notesOnly[id] {
				left := int64(1) << 40
				if decoded != nil {
					left = decoded.Left()
				}
				data, compressed, ok, past := d.storage(id, left)
				if past || ok && compressed && !decoded.Take(int64(len(data))) {
					d.childrenOver = true
					break
				}
				if ok {
					if _, _, read := d.cfg.Equation(data); read {
						continue
					}
				}
			}
			n++
			d.children[id] = n
		}
	}
	return d.children[id], d.childrenOver
}

// reads reports whether the embedded object with the given ID is a file that
// is read (Config.ObjectReads), and has the text drawn in the picture of it:
// that of an icon is its label. It is asked once for each. One that has no
// number among the children (childOf) is not read, such as a chart that could
// not be read in its place. What has to be expanded to tell, of the object and
// for the numbers, is taken from the decode budget in ctx; over says that it
// ran out, and then none is read.
func (d *Deck) reads(ctx context.Context, id uint32) (reads, over bool) {
	if d.cfg.ObjectReads == nil || d.icons[id] {
		return false, false
	}
	if n, over := d.childOf(ctx, id); n == 0 || over {
		return false, over
	}
	d.objMu.Lock()
	defer d.objMu.Unlock()
	if r, ok := d.objReads[id]; ok {
		return r.reads, r.over
	}
	decoded := gofastcore.DecodeBudgetFrom(ctx)
	// What the object says it expands to is not held against what is left of
	// the budget, only what is expanded: how much is left depends on what the
	// other workers have read, and the answer must not.
	o, _, ok, over := d.peek(id, 1<<40)
	if ok {
		l, expanded := o.Peek.(*lazy)
		if expanded && decoded != nil {
			l.most = max(decoded.Left(), 0)
		}
		reads = d.cfg.ObjectReads(&o)
		if expanded && (l.over || !decoded.Take(int64(len(l.buf)))) {
			reads, over = false, true
		}
	}
	if d.objReads == nil {
		d.objReads = map[uint32]objectRead{}
	}
	d.objReads[id] = objectRead{reads, over}
	return reads, over
}

// objectRead is what Deck.reads said of an object.
type objectRead struct{ reads, over bool }

// peek returns the object an ExOleObjStg record holds without expanding
// a compressed one: it is expanded as it is read. ok is false where it
// says it expands to more than limit (over), or nothing of it can be
// expanded.
func (d *Deck) peek(id uint32, limit int64) (o Object, compressed, ok, over bool) {
	r, found := d.object(id)
	if !found || r.Type != rtExOleObjStg {
		return Object{}, false, false, false
	}
	if r.Inst != 1 {
		return Object{ID: id, Data: r.Body, Size: int64(len(r.Body))}, false, true, false
	}
	if len(r.Body) < 4 || !zlibHeader(r.Body[4:]) {
		return Object{}, true, false, false
	}
	size := int64(le.Uint32(r.Body))
	if size > limit {
		return Object{}, true, false, true
	}
	// The deflate stream follows the two bytes of the header. Its
	// checksum is not looked at: what expands is what is read.
	l := &lazy{zr: inflate.NewRawReader(r.Body[6:], size), size: size, most: 1 << 40}
	// The first of it: an object of which nothing expands is none.
	var first [1]byte
	if n, _ := l.ReadAt(first[:], 0); n == 0 {
		return Object{}, true, false, false
	}
	return Object{ID: id, Peek: l, Size: size}, true, true, false
}

// lazy reads a compressed object, expanding it as far as it is read and
// no further. It is read by one goroutine.
type lazy struct {
	zr   io.Reader
	buf  []byte
	size int64 // what the object says it expands to
	done bool
	// most is how much of it may be expanded, and over says that more was
	// asked for: it was not expanded then, and reads as damaged.
	most int64
	over bool
}

func (l *lazy) ReadAt(p []byte, off int64) (int, error) {
	end := min(off+int64(len(p)), l.size)
	for int64(len(l.buf)) < end && !l.done {
		have := int64(len(l.buf))
		more := min(max(end-have, 64<<10), l.size-have)
		if have+more > l.most {
			l.over = true
			return 0, io.ErrUnexpectedEOF
		}
		l.buf = append(l.buf, make([]byte, more)...)
		n, err := io.ReadFull(l.zr, l.buf[have:])
		l.buf = l.buf[:have+int64(n)]
		if err != nil {
			l.done = true
		}
	}
	if off < 0 || off >= int64(len(l.buf)) {
		return 0, io.EOF
	}
	n := copy(p, l.buf[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

// Read reads the slide with the given index into a part.
func (d *Deck) Read(ctx context.Context, index int) *unit.Result {
	if index == d.Stored() {
		part := stored.NewPart(ctx, index+1)
		if d.vba != 0 {
			d.macros(ctx, part)
		}
		var cleaned clean.Counts
		for _, b := range d.actions {
			if !part.Add(b.Block) {
				break
			}
			cleaned.Add(b.cleaned)
		}
		unread, drawn, n := d.storedMasters(ctx, part)
		cleaned.Add(n)
		warn.Cleaned(part.Warn, cleaned, "")
		if d.cfg.Stored != nil {
			d.cfg.Stored(ctx, part)
		}
		limited := part.Finish()
		res := &unit.Result{Part: part.Part, Marks: &d.pics.Marks, Tally: unit.Tally{Damaged: part.Damaged, Limited: limited, Unread: unread, Drawings: drawn}}
		part.CountUnread(&res.Tally)
		return res
	}
	if len(d.slides) == 0 {
		res := &unit.Result{Part: gofastcore.Part{Kind: gofastcore.PartSlide, Number: 1}}
		msg := "the presentation lists no slides"
		if len(d.damaged) > 0 {
			msg = "the presentation's slides cannot be found: " + d.damaged[0] + " cannot be read"
		}
		res.Part.Warn(gofastcore.SeverityError, gofastcore.WarnPartFailed, msg)
		res.Part.Finish()
		return res
	}
	return d.slide(ctx, index)
}

// ObjectSlides returns, for each embedded object (by its ID, as Objects
// gives it), the number of the first slide that shows it, from 1: where
// it stands (Source.Origin). An object no slide shows is not in it.
func (d *Deck) ObjectSlides() map[uint32]int {
	out := map[uint32]int{}
	for i, ref := range d.slides {
		obj, ok := d.object(ref.persist)
		if !ok || obj.Type != rtSlide {
			continue
		}
		officeart.Walk(drawingOf(obj), func(c officeart.Rec, _ int) bool {
			if c.Type == rtExObjRefAtom && len(c.Body) >= 4 {
				if at, ok := d.byRef[le.Uint32(c.Body)]; ok {
					if _, seen := out[at]; !seen {
						out[at] = i + 1
					}
				}
			}
			return true
		})
	}
	return out
}
