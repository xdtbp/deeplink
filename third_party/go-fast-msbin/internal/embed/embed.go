// Package embed finds the objects a file of the three formats embeds as
// storages of its compound file, and hands each on as a file of its own.
//
// A Word file keeps its objects in the storage ObjectPool, one storage
// each; a workbook keeps them at its root, in storages named MBD and
// eight digits, its links to files in storages named LNK, and the state
// of the ActiveX controls that have no storage of their own in its Ctls
// stream, handed on whole, as it is. What a
// storage holds, and the file in it, is go-fast-core's oleobject's to
// say (a file in a stream, a compound document written out, or an
// equation, which is counted and not handed on); this package finds the
// storages, keeps to the decode budget, and hands the files on.
package embed

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/cfb"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/oleobject"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// Object is an embedded object: a storage of the file.
type Object struct {
	// Path is the storage's path from the root.
	Path []string
	// Link says the object is a link to a file outside, by the flag of
	// its "\x01Ole" stream ([MS-OLEDS] 2.3.3) or, in a workbook, by its
	// storage's name.
	Link bool
	// Stream says the object is a stream, not a storage: a workbook's
	// Ctls stream, which holds the state of its ActiveX controls that
	// have no storage of their own (FtPioGrbit.fPrstm), one after
	// another. It is handed on as it is.
	Stream bool
}

// CtlsStream is the stream of a workbook that holds the state of its
// ActiveX controls.
const CtlsStream = "Ctls"

// Find lists the embedded objects of a file, in the order of its
// directory, and counts those past the bound on their number.
func Find(f *cfb.File) (objects []Object, past int64) {
	add := func(path ...string) {
		if len(objects) == warn.MaxObjects {
			past++
			return
		}
		objects = append(objects, Object{Path: path, Link: oleobject.Inspect(f, "", path...).Link})
	}
	for _, name := range f.List() {
		if name == CtlsStream && f.Has(name) && !f.IsStorage(name) {
			if len(objects) == warn.MaxObjects {
				past++
				continue
			}
			objects = append(objects, Object{Path: []string{name}, Stream: true})
			continue
		}
		if !f.IsStorage(name) {
			continue
		}
		switch {
		case name == "ObjectPool":
			for _, child := range f.List(name) {
				if f.IsStorage(name, child) {
					add(name, child)
				}
			}
		case isNumbered(name, "MBD"):
			add(name)
		case isNumbered(name, "LNK"):
			if len(objects) == warn.MaxObjects {
				past++
				continue
			}
			objects = append(objects, Object{Path: []string{name}, Link: true})
		}
	}
	return objects, past
}

// isNumbered reports whether name is the prefix and eight hexadecimal
// digits, as a workbook names the storages of its objects.
func isNumbered(name, prefix string) bool {
	if len(name) != len(prefix)+8 || !strings.HasPrefix(name, prefix) {
		return false
	}
	for _, c := range name[len(prefix):] {
		if !(c >= '0' && c <= '9' || c >= 'A' && c <= 'F' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// Result is what Hand gives.
type Result struct {
	Children []*gofastcore.Document
	// Links counts the objects that are links to files outside.
	Links int
	// Equations counts the objects that are equations of Equation Editor
	// or MathType, which are not files to hand on: they are counted as
	// content that is not read.
	Equations int
	// Damaged names the objects that could not be read.
	Damaged []string
	// Deep counts the objects whose storages nest too deep to write out;
	// NamesCut, the packaged files whose names were cut to a label's
	// length.
	Deep, NamesCut int64
	// Limited says the decode budget ran out: the objects from there on
	// are listed and not read.
	Limited bool
}

// Hand hands the embedded objects to the caller's child extractor. With
// no child extractor, or with read false, each is listed without being
// read. What is handed on is taken from the decode budget in ctx.
func Hand(ctx context.Context, f *cfb.File, opts *gofastcore.Options, objects []Object, read bool) Result {
	var res Result
	decoded := gofastcore.DecodeBudgetFrom(ctx)
	for _, o := range objects {
		if o.Link {
			res.Links++
			continue
		}
		label := clean.Label(o.Path[len(o.Path)-1])
		if o.Stream {
			res.stream(ctx, f, opts, o, label, read, decoded)
			continue
		}
		obj := oleobject.Inspect(f, label, o.Path...)
		if obj.Kind == oleobject.Equation {
			res.Equations++ // counted, no child (Hands)
			continue
		}
		name, mime, size := obj.Name, obj.MIME, obj.Size
		if opts == nil || opts.Child == nil {
			// Listed, not read: there is nobody to read it.
			res.add(o, opts.ExtractChild(ctx, name, mime, nil, size))
			continue
		}
		if !read || res.Limited || ctx.Err() != nil {
			res.add(o, listed(name, mime, size))
			continue
		}
		left := int64(1) << 62
		if decoded != nil {
			left = decoded.Left()
		}
		name, data, cut, err := obj.Read(f, left)
		if cut {
			res.NamesCut++
		}
		switch {
		case err == nil:
		case errors.Is(err, cfb.ErrDeep):
			res.Deep++
			res.add(o, listed(name, mime, size))
			continue
		case errors.Is(err, cfb.ErrLimit):
			res.Limited = true
			res.add(o, listed(name, mime, size))
			continue
		default:
			// What was read before the damage, if anything, is handed on;
			// with nothing read, the object is listed, failed, so that
			// every object Hands has a child (its number is known before
			// it is read: ChildOf).
			res.Damaged = append(res.Damaged, label)
			if len(data) == 0 {
				d := gofastcore.New("")
				d.Source.Name, d.Source.MIME, d.Source.Size = name, mime, size
				d.Warn(gofastcore.SeverityError, gofastcore.WarnChildFailed, "its storage is damaged: nothing of it could be read")
				res.add(o, d)
				continue
			}
		}
		if !decoded.Take(int64(len(data))) {
			res.Limited = true
			res.add(o, listed(name, mime, size))
			continue
		}
		// data is the object's own: Read makes it (or writes the storage
		// out) for this call, and nothing writes into it again.
		res.add(o, opts.ExtractChild(ctx, name, mime, gofastcore.OwnedBytes(data), int64(len(data))))
	}
	return res
}

// stream hands on a stream of the file as it is (Object.Stream).
func (res *Result) stream(ctx context.Context, f *cfb.File, opts *gofastcore.Options, o Object, label string, read bool, decoded *gofastcore.DecodeBudget) {
	s, err := f.Open(o.Path...)
	if err != nil {
		res.Damaged = append(res.Damaged, label)
		d := gofastcore.New("")
		d.Source.Name = label
		d.Warn(gofastcore.SeverityError, gofastcore.WarnChildFailed, "its stream is damaged: nothing of it could be read")
		res.add(o, d)
		return
	}
	size := s.Size()
	if opts == nil || opts.Child == nil {
		res.add(o, opts.ExtractChild(ctx, label, "", nil, size))
		return
	}
	if !read || res.Limited || ctx.Err() != nil || !decoded.Take(size) {
		res.Limited = res.Limited || read && ctx.Err() == nil
		res.add(o, listed(label, "", size))
		return
	}
	data := make([]byte, size)
	if n, _ := s.ReadAt(data, 0); n < len(data) {
		// What was read before the damage is handed on.
		res.Damaged = append(res.Damaged, label)
		data = data[:n]
	}
	res.add(o, opts.ExtractChild(ctx, label, "", gofastcore.OwnedBytes(data), int64(len(data))))
}

// Icon reports whether an object of a Word document is shown as an icon: the
// bit fIcon (bit 6) of its ObjInfo stream ([MS-DOC] ODTPersist1).
func Icon(f *cfb.File, obj Object) bool { return info(f, obj)&0x0040 != 0 }

// info returns the first 16 bits of the ObjInfo stream of an object of a Word
// document ([MS-DOC] ODT), 0 where it has none.
func info(f *cfb.File, o Object) uint16 {
	if len(o.Path) != 2 || o.Path[0] != "ObjectPool" || o.Stream {
		return 0
	}
	s, err := f.Open(append(o.Path[:2:2], "\x03ObjInfo")...)
	if err != nil || s.Size() < 2 {
		return 0
	}
	var b [2]byte
	if k, _ := s.ReadAt(b[:], 0); k < 2 {
		return 0
	}
	return uint16(b[0]) | uint16(b[1])<<8
}

// Controls returns the number of the objects of a Word document that are
// ActiveX controls: storages of ObjectPool whose ObjInfo stream
// ([MS-DOC] ODT) has fOCX (bit 12) set.
func Controls(f *cfb.File, objects []Object) int {
	n := 0
	for _, o := range objects {
		if info(f, o)&0x1000 != 0 {
			n++
		}
	}
	return n
}

// listed is an embedded file that is named and not read, because a limit
// was reached before it. The child extractor is not called for it: there
// is nothing to give it.
func listed(name, mime string, size int64) *gofastcore.Document {
	doc := gofastcore.New("")
	doc.Source.Name, doc.Source.MIME, doc.Source.Size = name, mime, size
	doc.Warn(gofastcore.SeverityWarning, gofastcore.WarnChildNotExtracted, "a limit was reached before this file could be read")
	return doc
}

// add adds a document handed on for obj, which stands in the compound file
// as its storage (Source.Origin's Loc.Path, its path as the file names
// it; the caller gives the part that embeds it, where it knows it). A
// name of the path that holds a control character ("\x01Ole10Native")
// is written as gofastcore.PathEscape writes it; only a path that is
// not valid UTF-8 gives none.
func (res *Result) add(obj Object, d *gofastcore.Document) {
	if d != nil && d.Source.Origin == nil {
		if path := gofastcore.PathEscape(strings.Join(obj.Path, "/")); gofastcore.PathOK(path) {
			d.Source.Origin = &gofastcore.ChildPlace{Loc: gofastcore.Location{Path: path}}
		}
	}
	res.Children = append(res.Children, d)
}

// Hands reports whether Hand gives obj a child: every object but a link
// to a file outside and an equation, which are counted.
func Hands(f *cfb.File, obj Object) bool {
	if obj.Link {
		return false
	}
	if obj.Stream {
		return true
	}
	return oleobject.Inspect(f, clean.Label(obj.Path[len(obj.Path)-1]), obj.Path...).Kind != oleobject.Equation
}

// Reads reports whether obj is a file that opts.Child can be expected to read
// (Options.ReadsChild), by what Hand would hand on of it. f has size bytes.
// What is handed on is taken from the decode budget in ctx, as Hand takes it;
// over says that it ran out. It is not asked for an object that is shown as an
// icon: the label under that is in no file (Icon).
func Reads(ctx context.Context, f *cfb.File, size int64, opts *gofastcore.Options, obj Object) (reads, over bool) {
	if opts == nil || opts.Child == nil || opts.ChildReads == nil || obj.Link || obj.Stream {
		return false, false
	}
	o := oleobject.Inspect(f, clean.Label(obj.Path[len(obj.Path)-1]), obj.Path...)
	if o.Kind == oleobject.Equation {
		return false, false
	}
	// What is left of the budget depends on what the other workers have read,
	// and the answer must not: the object is held against all that the document
	// may decode, and then taken from what is left. It is no larger than the
	// file either, but where streams lie over one another.
	limit, all := size, opts.Limits.MaxDecodedBytes
	if all > 0 {
		limit = min(limit, all)
	}
	name, data, _, err := o.Read(f, limit)
	tooMuch := errors.Is(err, cfb.ErrLimit) && !errors.Is(err, cfb.ErrDeep)
	if tooMuch && limit == all || !gofastcore.DecodeBudgetFrom(ctx).Take(int64(len(data))) {
		return false, true
	}
	if len(data) == 0 || errors.Is(err, cfb.ErrLimit) {
		return false, false
	}
	return opts.ReadsChild(name, o.MIME, bytes.NewReader(data), int64(len(data))), false
}

// ChildOf returns the number, from 1, of the child Hand gives the object
// at path among objects, before they are handed; ok is false for one
// that gets none.
func ChildOf(f *cfb.File, objects []Object, path ...string) (n int, ok bool) {
	for _, o := range objects {
		if !Hands(f, o) {
			continue
		}
		n++
		if slices.Equal(o.Path, path) {
			return n, true
		}
	}
	return 0, false
}
