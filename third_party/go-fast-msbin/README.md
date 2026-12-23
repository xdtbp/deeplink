# go-fast-msbin

Extracts the binary Office formats (Word `.doc`, Excel `.xls` and PowerPoint
`.ppt`, as Office 97 to 2003 wrote them) into the shared go-fast document
model, [`gofastcore.Document`](https://github.com/go-fast-docs/go-fast-core).
Standard library and go-fast modules only.

**Status: v0.17.0 (2026-12-23), on go-fast-core v0.15.0 (schema 0.5).** The three
formats are read, encrypted files with their password.
[`SECURITY.md`](SECURITY.md) says what a hostile file cannot do and lists the
limits; [`CHANGELOG.md`](CHANGELOG.md) what each release holds. Changes not yet released are in [`changelog.d`](changelog.d), one file for each.

| Format | Extensions | `Source.Format` | State |
|---|---|---|---|
| Excel 97-2003 (BIFF8), Excel 5/95 (BIFF5) | `.xls`, `.xlt`, `.xla` | `xls` | read |
| Word 97-2003 | `.doc`, `.dot` | `doc` | read |
| Word 6/95 | `.doc` | `doc` | text (each run in the code page of its font's character set, else of the document's fonts or language; a run in a symbol font, Symbol, Wingdings and the others, as its font's codes, as in Word 97 to 2003 documents; in a file with extended characters (fExtChar), in units of two bytes: a unit past 0xFF is a character of two bytes of the run's code page, its high byte first, or of the document's where the run's has none of two bytes, a unit below 0x100 is its byte in the run's code page, a run with no font of its own taking the style sheet's standard font, and a unit whose high byte is 0x10 is its low byte in code page 1252: a rule seen in files, which no public specification states, as the Chinese and Traditional Chinese files of the corpus hold “ ” and ’ and LibreOffice reads them; the marks of a hyphen that does not break and of an optional hyphen as U+2011 and U+00AD), headings, tables, footnotes, lists of bullets (in a table cell the bullet is text of the cell), the label of an outline level or a numbered list whose descriptor gives text and no number (that text, as a bullet is given), numbered lists with their numbers (counted as Word counts them where that was seen; otherwise without a number, see the CHANGELOG for 0.11.0, and counted in `input.unread_content`); hidden text and hidden rows declared; text a tracked change removed given as notes; formatting with `Options.Spans` (a run's and its character style's, not its paragraph style's); headers and footers, comments with their author, field codes as notes and links as spans, as in Word 97 to 2003 documents; a template's WordBasic macros, named (see Macros below). Not read: the data of form fields (their names, a drop-down list's entries, a check box's state; what is chosen or typed is text); the numbers of outline levels and of heading styles (Word counts them as it lays the page out; they are not in the file, and how Word counts them is not known here; each paragraph given without its number is counted in `input.unread_content`); a template's AutoText (its glossary document: each entry is counted in `input.unread_content` as an "AutoText entry (Word 6/95)", as the glossary's `SttbfGlsy` and `PlcfGlsy` tell them apart; where they cannot be read or do not agree on the number of entries, the glossary is counted as one "AutoText glossary (Word 6/95)"); the code of WordBasic macros |
| PowerPoint 97-2003 | `.ppt`, `.pps`, `.pot` | `ppt` | read |

**Every block of a Word document (97-2003, 6 and 95) records its location**: the characters it covers, `Loc.Chars` and `Loc.CharsLength`, as Word counts them (character positions: in Word 97-2003 UTF-16 code units; in Word 6 and 95 bytes, or in a file with extended characters units of two bytes; in the document's one count over all its stories: the main text, then footnotes, headers, comments and the rest): a paragraph from its first character to its paragraph mark included; a table, and each row (`Table.RowLocs`), from its first paragraph to the mark that ends its last row; a footnote, endnote or comment its own story's characters; a field's code note the field from its begin mark to its end mark, in however many paragraphs; what a form field's data gives (a drop-down field's entries, a ticked check box) the field's characters, as its code note; what a paragraph holds and gives as a block of its own (a picture, text a tracked change removed) the paragraph's characters. A `.doc` has no byte place a reader opens, which is why these are characters, not `Offset`/`Length`. A position is 32 bits, in the file (its piece table) and in `Loc.Chars`; where a malformed file's counts of the stories' characters (in its file information block) add up to 4294967295 or more, a location that runs past that position ends there, never wrapped, with `input.repaired` saying how many.

**A block that stands at no cell and in no box on the slide records where it is in the file**: the bytes of its record in the stream `Loc.Path` names (`Loc.Offset`, `Loc.Length`), as go-fast-odf gives the place of an element and go-fast-ooxml that of a .xlsx sheet's `oddHeader` or a notes page's shape. The path is the stream's in the compound file, its storages before it with `/` between. The blocks of a sheet that is a chart, which has no cells (the chart's caption and its table), record the sheet's records in the workbook's stream, from its `BOF` record to its `EOF`, as go-fast-ooxml gives the blocks of a chart sheet the part that holds the chart's frame (`loc.path`). A sheet's page header or footer records its `Header`, `Footer` or `HeaderFooter` record in the workbook's stream (`Workbook`; `Book` in Excel 5/95), with the `Continue` records it runs on into; the texts of one `HeaderFooter` record share its bytes. A block of a notes page (a speaker's note, the page's own header or footer, a table) records its shape's record, a table's group's, in the `PowerPoint Document` stream, and has no box: a printed page's places are not the slide's. In the stored part: a defined name records its `Lbl` record in the workbook's stream; an Excel 4 macro sheet its records there that were read, from its `BOF` record to its `EOF`; a document variable the bytes of its value, with the count before them, in the document's table stream (`1Table` or `0Table`); a WordBasic macro of a Word 6/95 template the bytes of its code, which is not read, in the `WordDocument` stream; a VBA module the storage of its project's modules (`Macros/VBA`, `_VBA_PROJECT_CUR/VBA`: the path alone), as go-fast-ooxml gives a module the project's part; a pivot cache's table the cache's stream (`_SX_DB_CUR/0001`: the path alone). A custom property gives the stream it is in, the path alone: `%05DocumentSummaryInformation` (in a file encrypted with its properties, `EncryptedSummary`).

**A stream's or a storage's name with a control character is a path with the character escaped**, as go-fast-core's `PathEscape` writes it. A path (a block's `loc.path`, an embedded file's `source.origin.loc.path`) names a stream or a storage of the compound file as the file writes it, and a path holds no control character; the names of a compound file's property streams and of an embedded object's own streams begin with one (`\005DocumentSummaryInformation`, `\001Ole10Native`). Such a name is given with each control character as a percent sign and the two hexadecimal digits of each of its bytes, and each percent sign of such a name as `%25`: `%05DocumentSummaryInformation`. `gofastcore.PathUnescape` gives the name back, to open the stream by. A name with no control character is given as it is written, percent signs included, as before. Such a name gave no path before: a custom property had no location, and an embedded file, a VBA module or a chart's columns in a storage or stream so named had none. Only a name that is not valid UTF-8 still gives none.

What is read:

- **Workbooks**: one `sheet` part per sheet, in the workbook's order, named
  as the sheet is. Cells are given as they are shown, through their number
  formats, with dates in ISO 8601; a cell's text is as the cell holds it,
  white space at its ends included, and a cell that holds white space
  alone is not empty (go-fast-core's `numfmt.Format.TextKept` leaves out
  only the white space a format adds at the ends); the cells of a sheet make `table` blocks
  with their place (`Loc.Range`), found as go-fast-ooxml finds them, so that
  a workbook saved in either format gives the same tables. Each region is
  one table, however large: go-fast is not a chunker, and nothing is cut by
  size. A table has a row for each row of its range: row *i* of a table
  (from 0) is the first row of its `Loc.Range` plus *i*, and so
  `Table.RowLocs` is left empty for a workbook's tables. The cells a workbook may hold (`Extractor.MaxCells`, 20 million)
  and the text budget bound it; past either, the table keeps the rows that
  fit, the sheet ends there, and `limit.exceeded` says so, and of the text
  budget which row of the table is its last (see "A table the limit ends
  in" under Warnings). Merged cells,
  comments (`note`, `comment`) and, with `Options.Spans`, hyperlinks are
  read; a picture's own hyperlink is `Image.Href`, with or without
  `Options.Spans`; a comment, a drop-down list or a validation's message
  on a cell of a table follows that table; a number is in its cell's format
  with every digit it is stored with (`29.536178%` in a cell that shows
  `30%`), and so are a chart's values, or as Excel shows it, rounded, with
  `Options.Rounded` (`-rounded`); with `Options.Cells`, for each
  cell that holds a number, a date, a truth value or an error, or the
  result of a formula, its type, its formula where it has one, and the
  stored value where the text does not show it in full, written as ECMAScript writes a
  number (as `encoding/json` writes a float64): `1234567`, `0.000012345`,
  and with an exponent below 1e-6 and from 1e21 up (`1e+21`). A cell that
  shows nothing (a number its format shows as nothing, a formula whose
  result is the empty string; a formula whose record states no result
  that can be read, flagged in `input.repaired`: its formula, with no
  type and no value) keeps the same, its text empty, with where
  it links to if `Options.Spans` is set too, as the entry of a cell with
  text has it and as go-fast-ooxml gives it (such a cell with a link and
  nothing else has no entry, there as here): in the table
  around it, or, outside every table, in a table of such cells: they make
  regions among themselves by the rule the other cells do, apart from
  those cells, in reading order; the other tables are as without the
  option, and the blocks the sheet has without it stand in the same
  order with it: a comment, a drop-down list or a validation's message
  follows only a table of cells that show something, and stays where it
  is without the option. A table of cells that show nothing is not text
  the sheet shows: a sheet that holds only such cells is `part.no_text`
  (`part.image_only` where it has pictures) with the option as without
  it. Text in a symbol font is
  translated, run by run. Declared: `hidden` for a hidden sheet, hidden rows
  and columns, and a value its format shows as nothing; for a shape that is
  hidden or in a hidden group, with its text, its picture or its chart; for
  a drop-down list whose arrow is hidden or whose cells are all hidden;
  for a validation's message whose cells are all hidden (it sets no
  reason of its own: it carries what the file declares of the cells it
  is for, as their content does).
  Nothing in this format answers to `no_ink`: the text of a text box has
  no fill of its own. Sheets are read in parallel; the result does not
  depend on how many at a time.
  Beyond cells: formulas as text (`Options.Cells`), drop-down lists (`note`,
  `choices`), the messages of data validations of any kind (a `note` of
  type `attribute` for each of the input message's title and text and the
  error message's title and text, the attribute's name, `promptTitle`,
  `prompt`, `errorTitle` or `error`, in `attribute`, the cells it is for
  in `Loc.Range`, as go-fast-ooxml gives a .xlsx file's; `hidden` on a
  hidden sheet, as every block of it, and where every cell it is for is
  in a hidden row or a hidden column, as the table's region over those
  cells; given as shown where some of its cells are shown), page headers and
  footers (`header` and `footer` blocks, the headers before the sheet's
  cells and the footers after them, from the Header and Footer records and
  the HeaderFooter record's even and first pages: the left, centre and
  right sections a tab apart, the fields Excel fills in as its dialog
  names them, `&[Page]`, `&[Pages]`, `&[Date]`, `&[Time]`, `&[File]`,
  `&[Tab]`, `&[Path]`, `&[Picture]`, fonts, sizes and colours left out; an
  even page's where odd and even pages do not differ, and a first page's
  where the first does not, declared `hidden`; a custom view's are not the
  sheet's, as go-fast-ooxml gives a .xlsx sheet's `headerFooter`), text boxes, pictures (`image`), charts (a `caption` and a
  `table` with `role` `chart`, as go-fast-ooxml gives them: categories
  taken from several columns of cells, or several rows, are levels, a
  column of the table each, the outermost first), pivot tables
  (`role` `pivot`). The stored part has the defined names and the formulas
  of macro sheets, and, after the properties and the macros, the records
  of each pivot cache whose source is gone (another workbook, a database,
  scenarios, or a sheet or name the workbook no longer has: the records
  are data the file holds and shows nowhere): a `table` with `stored`
  `pivot_cache`, the names of the cache's fields as its header row and a
  row for each record (or, for a cache that keeps no records, the values
  each field takes, a column each), as go-fast-ooxml gives a .xlsx
  file's. A date of a cache is in ISO 8601 (a date at midnight is a
  date; a time alone, which the file keeps on day 0 of January 1900, is
  on 31 December 1899); one that is not a date that can be read (a year
  0 or past 9999, a month 0 or 13, a day its month does not have, an
  hour past 23, a minute or a second past 59) is not rolled over into
  another date: its cell holds the six numbers as written (`2024 2 31 10
  0 0`: year, month, day, hour, minute, second), and `input.repaired`
  (info) on the stored part gives the number of such dates. A cache whose source is a range of the workbook repeats cells
  that are read, and is not read again. Links to other workbooks are
  `input.external_reference`, and so is a pivot cache fed from outside
  the file, once. Not read: the formulas of a pivot cache's calculated
  fields, and the text boxes of Excel 5/95.
- **Word documents**: one `body` part. Headings, list items with their
  labels (a label a level numbers in a language's words or suffixes, the
  formats `ordinal`, `cardinalText` and `ordinalText`, is written in the
  language the file states for it, in French `1er`, `Un`, `Premier` and
  in English for every other language and for none, as go-fast-core's
  `numbering` writes them; the language is the first stated of: the
  level's own, in the character properties of its number; the
  paragraph mark's, by its own properties, its character style and its
  paragraph's style with the styles under it; the paragraph style the
  level belongs to; it is the order go-fast-ooxml and go-fast-rtf take it
  in, but that a .doc file has no language of the document under its
  styles, as a .docx file's document defaults or RTF's `\deflang` are:
  [MS-DOC] 2.6.1 leaves the language of text undefined by default, and
  the language in the file's header is that of the program that wrote
  it, which is not taken; nothing is guessed from the text. A language
  identifier is read by go-fast-core's `langid`, the table of [MS-LCID]
  2.2 (`0x040C` is `fr-FR`, `0x0C0C` `fr-CA`), as go-fast-rtf reads RTF's
  `\lang`; one the table does not name is named by its primary language
  where the table has one language under it (`fr` for a French one,
  primary language `0x0C`), and `0x0400` and any other identifier
  `langid` gives no tag state no language. The
  lists of Word 6 and 95 are numbered in digits, roman numerals and
  letters only, which no language changes), quotations and code, by go-fast-ooxml's rules (a style's name
  read by go-fast-core's `KindOfStyle`, as in every library: Title,
  Subtitle, Heading 1 to 10, Quote, Preformatted Text and the rest; an
  empty paragraph of the Horizontal Line style in the body is a
  `thematic_break`, and so is Word's horizontal line, a shape marked one,
  as go-fast-ooxml and go-fast-rtf give it); tables with merged
  cells and header rows (a list item in a cell keeps its label as text
  of the cell, the label alone where the item has no text, as Word shows
  a numbered column; one in a cell merged into the one above it is
  neither numbered nor counted, as Word shows it; in the body an item
  with only its label gives no block); footnotes and endnotes with their numbers (in the format, from the first number and restarting as the document and its sections say, as go-fast-ooxml numbers them). A numbering format, a list level's or the notes', is named for go-fast-core's `numbering` as [MS-OSHARED] 2.2.1.3 (MSONFC) names its code, by the name of ST_NumberFormat a .docx file writes for the same format (the code 45 is `hebrew1`), as go-fast-rtf names the `\levelnfc` of an RTF file; a code that table does not name is `nfc` and its number (`nfc60`). A format the numbering does not write is written in decimal and counted in `text.numbering_format_unknown`;
  comments (with their dates where the file keeps them, Word 2002 on);
  tracked deletions as notes, with `author` and `date`. The date of a
  comment and of a tracked deletion is a date and time packed in 32 bits
  (DTTM, [MS-DOC] 2.9.52), given in ISO 8601 with no zone
  (`2024-03-04T14:30:00`). A packed date of zero is no date. One that is
  not a date (a month 0 or 13, a day its month does not have, an hour
  past 23), of a deletion or of a comment, is not made into another date
  and not dropped: `date` is then the number as written (`130218624`),
  and `input.repaired` (info) on the body gives the number of such
  notes, as go-fast-rtf reads the same packed dates of an RTF file.
  There is no key of `Metadata.Extra` for the date of a note, so it
  stays on the note; for the notes of building blocks the warning is on
  the stored part. Then the results of fields as text and
  their codes as notes. A `SYMBOL` field whose result holds no text, as
  Word writes one (an empty result between its separator and its end
  mark, or no separator at all, which is how Word 6 and 95 write an
  inserted symbol), gives its character in the text where the field
  stands, as go-fast-rtf gives it, with the formatting, the display
  reasons and the link of the run its end mark is in. The field is known
  by the type number the file stores for it ([MS-DOC] 2.9.90, 0x39) where
  it stores one, and otherwise, as in Word 6 and 95, by the first word of
  its code. The code is decimal, or hexadecimal after `0x`. With
  `\f "font"` naming Symbol, Wingdings, Wingdings 2, Wingdings 3 or
  Webdings, the character is the one the font draws for the code (go-fast-core's
  `symbol`; a code of 0x20 to 0xFF, or of 0xF020 to 0xF0FF by its low
  byte), U+FFFD with `text.unmapped_glyphs` where the font has none;
  otherwise with `\u` it is the Unicode character of that code point,
  with `\j` the character of the code in code page 932 (one byte or
  two), and with `\a` or none of these the character of the byte in the
  document's code page (a font `\f` names that is not one of the five is
  not looked at): in Word 6 and 95 the code page the document's text is
  read in, by its fonts or its language, as go-fast-rtf reads the byte in
  an RTF file's `\ansicpg`; in Word 97 to 2003, whose text is Unicode
  and whose text of one byte to a character is windows-1252 ([MS-DOC]
  2.9.73), windows-1252, as go-fast-ooxml reads a `.docx`'s. `\h` and
  `\s` say nothing of the character. A field with no code that can be
  read, or with a code that is not a byte where a byte is asked for,
  gives no character; half of a surrogate pair with `\u` is U+FFFD,
  counted in `text.unmapped_glyphs` with the symbol fonts' codes. A
  result that holds text stays as it is, whatever the instruction says,
  and the instruction is kept as its note either way. A field in
  another's code shows nothing. Form fields are given as go-fast-ooxml gives a .docx's
  legacy ones: the note of a form field's code carries its name in
  `field`, a drop-down field's entries follow it as a `choices` note, and
  a ticked check box as a block `checked` with `control` `checkbox` and
  its name in `field` (a box left at its default state has the state its
  default says), what is chosen or typed being the text the document
  shows: a drop-down field, which has no result text of its own, gives
  where it stands the entry its data says is chosen (`FFDataBits.iRes`,
  [MS-DOC] 2.9.79, counted from 0), or where that says none the
  one it starts with (`wDef`): 25 is what Word writes for a field with
  no result of its own, which shows its default (a check box reads it
  so), and Word's lists hold 25 entries at most, so 25 names an entry
  only in a list that has an entry 25 and otherwise says the default,
  `wDef`, is chosen, as go-fast-rtf reads `\ffres25`; an entry the list does not have, or one
  with no text, gives nothing, and a field that does have result text
  keeps that; the macros a form field runs when it is entered and when it is
  left are named on the note of its code, in `entry_macro` and
  `exit_macro`, and the field is a field that runs a macro in
  `input.active_content`; links; headers and footers once each; bookmarks as
  anchors; text boxes at their anchors; Microsoft Graph charts read in
  place from their datasheets, as on a slide (a chart table after the
  paragraph, and no embedded file); the text of WordArt shapes (a
  watermark is one), as a paragraph a line, a header's line in a header;
  pictures (one in a `HYPERLINK` field's
  result or with a hyperlink of its own is a link, `Image.Href`, with or
  without `Options.Spans`); document variables in the
  stored part, and a template's AutoText (its glossary document) after
  them, each item read as the body is, its blocks `stored`
  `building_block` with the item's name in `name` and, for a named
  AutoText item, `gallery` `autoTxt` (a formatted AutoCorrect item has
  none), as go-fast-ooxml gives a .dotx file's building blocks. With `Options.Spans`: bold, italic, underline, strike-through,
  super- and subscript, as a run or its character style sets them (what
  a paragraph's style gives every run is no span, as go-fast-ooxml reads
  a .docx file). Declared: `hidden` for hidden text and hidden shapes,
  hidden text being what the hidden switch or the special hidden switch
  (`sprmCFVanish`, `sprmCFSpecVanish`) marks, as go-fast-ooxml reads
  `w:vanish` and `w:specVanish` (the field-code hidden switch,
  `sprmCFFldVanish`, has no counterpart in a .docx file and is not read),
  wherever the text ends up: on a span of a paragraph or a note (a
  footnote, a comment, text a tracked change removed); on the cell of a
  table that holds hidden text (the whole cell: a cell is text without
  parts); on a row of a table whose end mark is hidden (the whole row); on
  a picture or a shape that stands in hidden text or in a hidden group;
  on a header or footer the document's own settings switch off, with
  what follows it: a first-page one where no section that uses it has a
  different first page (a section whose own is empty uses the one before
  it), an even-page one where the document does not have different odd
  and even pages. A header or footer whose text is also that of one that
  is shown is given once, and shown. A table in a header or footer is
  one block of it, rows on lines and cells parted by tabs, with a span
  over a cell declared hidden. A picture in a header or footer, in the
  line of its text or anchored in it, is an `image` block among its
  blocks, after its paragraph, each time a header or footer has it; the
  paragraphs of a text box anchored there are lines of the header or
  footer; as go-fast-ooxml gives them. A text box of the headers' story
  that no shape of a header or footer given holds is not given: nothing
  in the file says which header or footer, or which section's, it belongs
  to; each that has text is counted in `input.unread_content` ("text box
  of the headers and footers that no header or footer holds"). Nothing in this format answers to
  `no_ink`: the text fill of Word 2010 is kept only in the newer format.
- **Presentations**: one `slide` part per slide, in the order of the show,
  with the size of a slide in points and the place of every block on it
  (`Loc.BBox`). The title is a `heading` and the part's name; the body's
  paragraphs are list items with their level and their bullet or number, as
  the slide's master and the paragraph say; text boxes are paragraphs; a
  table is a `table`, with `Attrs["name"]` the name the file gives its
  group (`wzName`, "Table 3") where it gives one, held to the length of a
  name and not charged to the text budget, as go-fast-ooxml names a table
  by its frame; pictures are `image` blocks; comments are `note` blocks,
  with `author` and `date` (eight numbers of 16 bits in the file: year,
  month, day of the week, day, hour, minute, second, thousandths; given
  in ISO 8601 with no zone. All zero is no date. One that is not a date,
  with a year before 1601 or past 9999, a month 0 or 13, a day its month
  does not have, an hour past 23 or a minute or second past 59, is not
  dropped and not given as a date: `date` is then the eight numbers as
  written, `2024 2 0 31 10 0 0 0`, and `input.repaired` (info) on the
  slide gives the number of such comments).
  Speaker's notes are text with its formatting and links, read as
  go-fast-ooxml reads them in a .pptx file: after the slide's blocks, the
  text of every shape of its notes page is a `note` of type `speaker`, a
  paragraph at a time, and a table there is a `table`, named as on a
  slide, in the order the shapes of a slide are read in; a page-number
  field shows the slide's number. The page's own header and footer follow
  as `header` and `footer`, then the notes master's header and footer
  (where the page has none of its own) and its own text, by whether it is
  in the upper or lower half of the page; a header or footer the
  presentation does not show is declared `hidden` (a presentation with no record of what notes pages show, which [MS-PPT] makes optional and gives no default for, shows them, as a .pptx notes master with no `p:hf` does). Not given: the picture
  of the slide, and the date and page-number placeholders, which Office
  fills in when it prints. Pictures, Microsoft Graph charts, sounds and
  videos and other embedded objects (equations among them) on a notes
  page, and on the notes master (once for it, however many pages show
  it), are not read and are counted in `input.unread_content`; a chart or
  an equation only notes pages or the notes master show is listed with
  the embedded files.
  Blocks of a notes page have no box: a printed page's places are not
  the slide's; each records its shape's record in the stream instead
  (`Loc.Path`, `Loc.Offset`, `Loc.Length`). The handout master's header, footer and text of its own are
  given once, with the first slide, as `header` and `footer`, as
  go-fast-ooxml gives a .pptx handout master. What a master puts on every
  slide that follows it follows go-fast-core's rule for a master's
  content, as go-fast-ooxml and go-fast-odf give it: its own text,
  pictures and tables, after the slide's own shapes, as `header` and
  `footer` (a table as a `table`), and the date, the footer and the
  number of the slide, where the slide has no shapes of its own for them,
  in their place among the slide's shapes, as `footer`, with what the
  slide puts in their fields. Where the slide does not show its master's
  shapes, or a title master its master's, or the presentation or the
  slide says a date, footer or number is not shown (or none on title
  slides), each is given all the same, declared `hidden`, the slide's
  number too; what a title master repeats of its master in the same place
  is given once, or twice where one copy is shown and the other not.
  Each block from a master, the notes master or the handout master
  records the place of its shape's record (a table's group's) as bytes of
  the `PowerPoint Document` stream (`Loc.Path`, `Loc.Offset`,
  `Loc.Length`), as well as its box on the slide. The order is go-fast-ooxml's, by
  go-fast-core's `order`: the title, then each top-level shape or group as
  one unit (a group's shapes together), from the top down and left to
  right among units that start beside each other, what lies outside the
  slide after what is on it, and what has no place last; a notes page the
  same, on the page's size. A Microsoft Graph chart is
  read with the slide that shows it, from its datasheet, as a chart's table.
  With `Options.Spans`, links: a link to another slide of the presentation
  has no address and is not given, as in go-fast-ooxml. A picture a click
  on follows a link is a link (`Image.Href`, with or without
  `Options.Spans`), but not one whose click starts a program, runs a macro
  or opens a file. Declared: `hidden`
  for a slide left out of the
  show, and for a shape that is hidden or in a hidden group, with what it
  holds (in a table made of a group's shapes, the cell of a hidden shape).
  Nothing in this format answers to `no_ink`. The presentation is what its
  last edit left of it; slides are read in parallel. A file saved for
  PowerPoint 95 and 97 both is read from the PowerPoint 97 copy it holds. Not read: sound and
  video, and tables that are embedded Word or Excel objects (read as
  embedded files).
- **Equations** of the Equation Editor and of MathType, in Word documents
  and presentations, in UnicodeMath, the linear form go-fast-ooxml writes
  the equations of the newer formats in: `x=(−b±√(b^2−4ac))/(2a)`,
  `∑_(i=1)^n▒(x_i)`, `■(a&b@c&d)`. Every character of the equation is kept,
  in order. In a Word document an equation is text of its paragraph, and a
  paragraph that is an equation and nothing else is a `formula` block with
  `notation` `unicodemath`; on a slide an equation is a `formula` block
  where its picture stands. An equation that is read is not listed among
  the embedded files; one that cannot be read stays a picture and an
  embedded file. A character Unicode has nothing for is U+FFFD, with
  `text.unmapped_glyphs`. Not read: equations in workbooks and in Word 6/95
  documents (embedded files, as before).
- **Properties** (`Metadata`), from the two property-set streams: title,
  subject, author, keywords, dates, application; comments, template, last
  author, revision, category, manager, company and the program's version in
  `Extra`, under the keys go-fast-ooxml uses. A date of zero (a FILETIME
  of zero, as Office writes for a date not set) is no date, and nothing
  is said. Any other that is not a date that can be read (a FILETIME
  past the year 9999; a date kept as a count of days, VT_DATE, outside
  the years 100 to 9999 or not a number) fills no field: it is kept as
  written, the number in decimal, in `Extra` under the key go-fast-ooxml
  keeps the same date under (`created`, `modified`), and said in
  `input.repaired` (info) in the words of go-fast-ooxml, go-fast-odf,
  go-fast-pdf and go-fast-rtf ("the PIDSI_CREATE_DTM of the summary
  information is not a date that can be read; it is kept as written in
  Metadata.Extra["created"]"; the saved date is the PIDSI_LASTSAVE_DTM).
  When the document was last printed (the PIDSI_LASTPRINTED of the
  summary information) is in `Metadata.Extra["printed"]`, the one key of
  the series for it (go-fast-rtf's, and go-fast-ooxml's for
  `cp:lastPrinted`), in the form go-fast-ooxml gives a .docx's in
  (`2026-03-01T09:21:44Z`: a FILETIME is in UTC); one that is not a date
  that can be read is there as written, the number in decimal, with the
  same warning ("the PIDSI_LASTPRINTED of the summary information is not
  a date that can be read; it is kept as written in
  Metadata.Extra["printed"]"), and a date of zero is no date. The properties the author or
  a program defined are stored data, as in every library: a block of the
  stored part each, `stored` `custom_property`, with the name as written in
  `name` ("Checked By: Someone"); a property's date that is not a date
  that can be read is the number as written there too, and
  `input.repaired` gives the number of such properties. Text is decoded from the code page the
  stream names; a floating-point or currency number is written as a cell's
  stored value is (`1234567`, `12.3456`, `1e+21`).
- **Macros**: a VBA project is `input.active_content`, and the source of each
  module is a `code` block in the stored part (`stored` `macro`, `Language`
  `vba`). Nothing is run. A module whose source text is empty (removed,
  so that only its compiled code runs, or empty) is counted in
  `input.unread_content` ("VBA module with no source text (its compiled
  code not read)"). A workbook that lists modules of a VBA project
  among its sheets (Excel 5/95 module sheets) where the file has no VBA
  project that can be found says them in `input.active_content` ("VBA
  module sheet (macros)") and, since their code is not read, in
  `input.unread_content` ("VBA module sheet (its code)"). What an action
  of a presentation would run is read as text, as go-fast-pdf reads what a
  Launch action would start: a `code` block without a language (`stored`
  `macro`) of one line, "Action run macro: " and the macro's name or
  "Action start program: " and the program (the action's
  `MacroNameAtom`), "Action OLE verb: " and the number of an embedded
  object's verb, "Action open file: " and the address of a link to a file
  or another presentation. It records its location: the action's record,
  as bytes of the `PowerPoint Document` stream (`Loc.Path`, which is
  `PP97_DUALSTORAGE/PowerPoint Document` in a file saved for PowerPoint 95
  and 97 both; `Loc.Offset`, `Loc.Length`); a link written in several
  runs is one action, from the first run's record to the last's. There is
  a block for each action, however many run the same, so that each block
  traces to its source. The actions of a slide and its notes page are
  given on the slide, after what it shows, and then those of the
  master's shapes the slide shows, of its date, footer and number, and
  of the notes master's (where the slide has a notes page), each declared
  `hidden` where the slide does not show its shape; those of the handout
  master after what it puts with the first slide; each counted once
  however many slides show it. Those of a placeholder of a master, the
  notes master or the handout master, which no slide or page shows (a
  slide's own placeholder takes after its text and look, not its
  actions), are in the stored part, once. A master no slide follows (a
  template's, or a design no slide uses any more) is read only when
  `Options.UnusedMasters` asks for it (`-unused-masters`), as
  go-fast-ooxml and go-fast-odf read theirs; without it, the default, its
  shapes are not read, and nothing of them is given or counted, the
  actions of its shapes and placeholders neither. With it, it is in the
  stored part: its own text, pictures and tables as a slide that followed
  it would be given them, each block with its place and its box, stored as
  `master` with the name the master's record gives it in `name` (its slide
  name, or the name of its design, which PowerPoint shows as the
  master's), then what the actions of its shapes and of its date, footer
  and number placeholders would run, as `macro`; those of its other
  placeholders are with the other masters' placeholders'. Each counts
  once. Its placeholders, those of the date, the footer and the slide's
  number among them, are filled only by a slide and are not given; a field
  in its own text keeps the character the file writes for it,
  as no slide gives it a number or a date. Word 6/95 keeps
  WordBasic macros in a template (a `.dot`, or a `.doc` that is one), in a
  command table in its WordDocument stream (`fcCmds`; its records are those
  of Word 97's `Tcg` in [MS-DOC], coded as these versions write them). In a
  Word 6/95 file that has one, each macro is `input.active_content`
  ("WordBasic macro"), and is a paragraph of the stored part (`stored`
  `macro`, its name in `name`) with its name and, after a colon, the
  description the file gives it ("AutoOpen: Runs when the document opens.").
  Its code, which is WordBasic in a tokenized form, is not read: it is
  counted in `input.unread_content` ("WordBasic macro (its code not read)",
  or "execute-only WordBasic macro (its code not read)" for one whose code
  is XORed with a key, as Word makes a macro execute-only). A macro the
  table names nowhere is counted, and gives no name. The table's menus and
  toolbars are stepped over, not read. A table that cannot be read to its
  end (it lies outside the stream, does not begin as one does, runs past its
  length or has a record of a kind whose layout is not known here) is
  `input.stream_damaged` ("the macro table"), and the macros read before
  that are kept; a macro whose code lies outside the stream is not counted,
  and the table is damaged.
- **Embedded files** (`Children`, through `Options.Child`): a file wrapped by
  the object packager, an Office Open XML package, the content another
  program stored, and a document held as a storage of the file (a workbook in
  a Word document), which is written out as a compound file of its own, as
  go-fast-core's `oleobject` reads them (the code moved there from this
  library). An equation of Equation Editor or MathType that is not read as
  text is no file: it is counted in `input.unread_content` ("1 equation"). A
  linked object is `input.external_reference`; nothing is fetched. The state
  of an ActiveX control is handed on as any object's: its storage, or, for
  the controls of a workbook that keep theirs in the `Ctls` stream
  (`FtPioGrbit.fPrstm`), that stream, whole, as it is, named `Ctls`. Without
  `Options.Child` the files are listed, with their names, kinds and sizes. A
  presentation keeps its embedded files compressed, and one that is only
  listed is expanded no further than it takes to say what it is: its size is
  then the size it states, which for a file whose compressed data breaks off
  is more than could be expanded.
- **Encrypted files**, with `Options.Password`: XOR obfuscation, the RC4
  encryption of Office 97 and RC4 with a CryptoAPI key, for the three
  formats. The password is checked against what the file keeps for that
  before anything is decrypted: without one the error wraps
  `ErrPasswordRequired`, with a wrong one `ErrWrongPassword`. A workbook
  encrypted with the password Excel uses when none was set (a protected
  workbook with no password to open it) is read without being given one. The
  document's `Metadata.Encrypted` is set, whoever's password opened the
  file, and it has the warning `input.decrypted`, which names the scheme and
  says which password that was. These
  schemes are weak: they are read because files kept in them exist. Each
  is checked against files other programs wrote, but for the XOR obfuscation
  of Word documents, of which none was found: there, LibreOffice opens what
  this project's test writer obfuscates, with the same password. The
  properties of an encrypted presentation, which are kept encrypted in a
  stream of their own, are read from it. Not read: the properties of a
  workbook or Word document that encrypts them in the same way (none was
  found to check a reader against); such a file has the properties its
  plain streams hold.
- **The data of a picture** (`Options.Images` is `ImagesData`) is the
  picture as the document shows it, as go-fast-core's README has it
  (Images), in PowerPoint 97-2003 and for the floating pictures of Word
  97-2003: turned as its shape's rotation says, and in PowerPoint that of
  the groups it is in, and mirrored where the file says that the shape's
  flip holds for the picture (`fFlipHOverride`, `fFlipVOverride`,
  [MS-ODRAW] 2.3.2.12), to the nearest of the eight positions that right
  angles and mirrors give. The flags of the shape alone (`fFlipH`,
  `fFlipV`) do not mirror it: Office 97 and 2000 do not know the override,
  and the thumbnail PowerPoint 2000 made of a slide with such a picture
  shows it unmirrored. `Image.ID` then has the position after the
  picture's name (`image5.png-r90`), and the size is that of the picture as it
  is shown, with `ImagesMeta` too. Given as stored: every picture that is
  shown as it is stored, with the file's own bytes, but for a JPEG of four
  inks (below); a turned one that is not a PNG or JPEG, or cannot be
  decoded, with the warning
  `image.as_stored`; and, without a word, what is not looked at: a turned
  picture in Excel or in the line of a Word text, the turn of the group a
  Word picture is in, a group that is mirrored, and Word 6 and 95. The
  data's transparency and, but for a JPEG of four inks, its colours are as
  they are stored.
- **A picture that is cropped is given whole**, as the file holds it, in
  PowerPoint, Word and Excel 97-2003: what its shape cuts off
  (`cropFromTop`, `cropFromBottom`, `cropFromLeft`, `cropFromRight`,
  [MS-ODRAW] 2.3.23) is not cut from the data. `Image.Crop` says what is
  cut off and how large the picture is whole, with `ImagesMeta` too, so
  that a program can cut the part that is shown itself; `Image.ID` and the
  size are those of the whole picture. The crop is to a rectangle: the
  shape a picture is cut to is not applied.
- **A JPEG of four inks (CMYK) is given as an RGB JPEG**, also where the
  document does not turn it, as go-fast-core's README has it
  (Images): few programs show the colours of inks, and some show them
  inverted. Its `Image.ID` does not say so. One that cannot be decoded is
  given as it is stored, with the warning `image.as_stored`.
- **Pictures that are turned or made RGB are made several at a
  time**, on the workers that read the parts (`Options.Workers`, all the
  CPUs by default), with up to 256 MiB for all that are made at once. A
  photograph of 12 megapixels takes about a quarter of a second of one
  worker. The document is the same with any number of workers.
- **A drawing of Windows (WMF, EMF) is read for two things**, by
  go-fast-core's `metafile` and as its README has them (Images), in Word
  97-2003, Excel and PowerPoint. One that paints one bitmap and nothing
  else that is seen is given as that bitmap: a PNG, with `-bitmap` in its
  `Image.ID` (`image3.wmf-bitmap`). Any other is given as it is stored; it
  is never drawn. The text that it draws is a `note` of type `picture_text`
  after it, with the same place, and with `ImagesNone` too: the labels of a
  diagram, or the cells of a worksheet that a slide shows. A drawing shown
  many times, such as a logo of a master, has its text once. A drawing that
  several entries of the store name is read once for them all, however many
  name it, and what is gone over of it — a record's whole body, where
  records lie over one another — counts against `Limits.MaxDecodedBytes`.
  With `ImagesNone` these drawings alone are read of the pictures. What
  cannot be read of them (records of EMF+, damage, text whose characters
  the file does not give) is counted in `input.unread_content`; a drawing
  that cannot be expanded, its compressed head or its compressed end broken,
  is a damaged drawing, one of those. A drawing of the
  Macintosh (PICT) is given as it is stored, and its text is not read and
  not counted.
- **The picture of an embedded object says which file it stands for**: its
  `Attrs["child"]` is the number of the file in `Document.Children`, in
  Word 97-2003, Excel and PowerPoint. Where `Options.Child` can be expected
  to read the file (`Options.ReadsChild`), the text drawn in its picture is
  left out, as the file itself has it, but for the label of an icon, which
  the file does not have. An object is shown as an icon by a flag of its
  own format: the `fIcon` bit (0x0040) of a Word object's `ObjInfo` stream,
  the `fIcon` flag (`pioIcon`, 0x0008) of a workbook's `Obj` record's
  `FtPioGrbit`, or `drawAspect` `DVASPECT_ICON` of a presentation's
  `ExOleObjAtom`. A Microsoft Graph chart read in place from its datasheet
  leaves the labels its picture draws out too: they are the chart's table,
  and no `picture_text` note is given. The command says so
  (`Options.ChildReads`) of every Office file that opens, an encrypted one
  with its password, but not where `-children=false` leaves the embedded
  files out of Markdown, HTML and text.
- **A picture's name** (`Image.ID`) is its number in the store that the
  file keeps its pictures in (`image5.png`), that of a template's AutoText,
  which has a store of its own, after `image-a` (`image-a1.png`), and that
  of a picture in the line of a Word text its place in the `Data` stream
  (`image-d1024.png`).
- **Without pictures** (`Options.Images` is `ImagesNone`): no `image`
  block is given, and a picture's alternative text, text its author
  wrote, is kept, as go-fast-core's README has it for every library: a
  `note` with `type` `attribute` and the text, where the image block
  would stand (in a Word document among the blocks of its paragraph,
  with the paragraph's `Loc.Chars`; on a sheet at the picture's cell,
  `Loc.Range`; on a slide with the shape's box and record), with
  `attribute` `wzDescription`, the name the three formats give the text
  (the property of the shape that shows the picture, [MS-ODRAW]
  2.3.4.3). A picture with no alternative text gives nothing, and the
  other blocks are those a reading with pictures gives (two paragraphs
  of code with a picture between them stay two blocks). The note
  carries what the file declares of the picture, as its `image` block
  does with pictures: the note of a picture the file declares hidden is
  `hidden`. It carries nothing else of the picture: not the address it
  links to, its name or size, nor the number of the document of the
  embedded object it shows (`child`), which is among the children all
  the same; in the stored part it is marked as every block there is
  (`stored`, `name`). A picture's alternative text is the picture's, not
  text of the part: a part of pictures and no text is `part.image_only`
  whether they have alternative text or not, and so whatever
  `Options.Images` is, with `ImagesNone` too, where the alternative text
  stands as notes. With pictures
  (`ImagesMeta`, the default, and `ImagesData`) nothing changes: the
  alternative text is the `image` block's text.
- **Damaged containers**: a wrong byte-order mark, a directory whose chain of
  sectors breaks and lost short streams are read past, with `input.repaired`.

What is declared is only what the file states in one switch or one value
of the content or of what holds it, as go-fast-core's README, "What the
file declares", says. Colour, size, position and overlap are not judged:
text the colour of what is behind it, text too small to read, a shape off
the page or the slide, or one over another, is given as any other text,
with nothing declared of it.

The format is decided from the file, never from its name: all three are
compound files, told apart by the streams they hold. Excel 2 to 4, Word 2 and
older and PowerPoint 95 and older are not read; neither is a file of
another format under one of these names (RTF, HTML, a zip package). Each is
refused with a message that says which it is.

## Known limitations

- **The text of earlier saves is not read.** A Word document saved with
  "fast save" and a presentation saved several times can still hold, in
  bytes the document as it stands no longer points to, text that was later
  deleted or replaced. The library reads the document as its last save left
  it and gives none of that text, and nothing in the output says whether a
  file holds any. This was decided, not overlooked: it will be looked at
  again if someone needs it.
- What each format's entry above lists as "Not read". Where the library can
  tell that a file holds such content it says so with
  `input.unread_content` (see below).

## Warnings

Every warning has one of the codes all go-fast libraries share (go-fast-core's
README, "Warnings"); this library has none of its own. Each is raised once
per part or per document, with a count, naming every kind it counts;
`limit.exceeded` is raised once for each bound reached, its message for the
text and decode budgets worded by go-fast-core (`TextLimitMessage`,
`DecodeLimitMessage`: "the limit on text (Limits.MaxTextBytes) was reached;
the sheet is cut off there").

**A table the limit ends in keeps the rows read whole.** A table's room
is taken row by row as its rows are read (a table read whole has taken
128 bytes, 48 for each row and 16 for each cell of its grid, besides its
text, and 24 and its strings for each cell's detail: go-fast-core's
`BlockCost`, `RowCost`, `CellCost` and `DetailCost`, its rule since
v0.9.1). In a Word document and on a slide the row
being read when the limit is reached is left out, a row being whole or
not there at all, and the table is given with the rows before it; the
warning says after which row, in go-fast-xml's words: "the limit on text
(Limits.MaxTextBytes) was reached; the table is cut off after its row 21;
the document is cut off there" (on a slide "...; the slide is cut off
there"). N counts the rows of the block, header rows with them. A table
with no row before that one gives no block, and the warning names no
table. A Word table that is cut records as its location its characters as
far as the last row kept (from its first character to the mark that ends
that row): the characters that were read into it. A table in a cell of
another table is that cell's text, so it is the outer table that is cut,
before the row of that cell. A sheet's rows are read before its tables
are made, while the limit has room for them, their cells and their text
(a row of the sheet counted as a row of one table), so a sheet says one
of two things, or both. Of a table that lost rows it had read, for which,
with its block, or as rows of several tables side by side, there was no
room: "the table is cut off after its row 99;
the sheet is cut off there". The tables are made one after another within
the limit, in the order in which they are given (by their first cells,
from the top of the sheet, then from the left): any after the one that is
cut off is left out, so what a limit leaves of a sheet's tables is their
beginning, with no hole in it, and where a sheet is cut off no later
sheet takes the room that is left. Of a table that has every row read, the last
of them the last row read before reading stopped at the limit, where the
reader does not know whether the table goes on: "reading stopped inside a
table, which has its rows up to row 100; rows after it, if the file has
any, are not read; the sheet is cut off there". Several such tables (side
by side on a sheet) are named together, at most eight: "reading stopped
inside 2 tables, which have their rows up to rows 100, 100, in the order
of their blocks; rows after those, if the file has any, are not read; the
sheet is cut off there". go-fast-xml ends these sentences with the bytes
of input left unread; this library counts no such figure and ends them
with what is cut off, as it did, and as go-fast-ooxml does. A chart's
table is taken row by row too, after its block with its name and the
ranges of its columns, and one that is cut keeps the rows that fit; the
warning
does not name it, and the stored part keeps its own sentence.

Besides the warnings about parts, limits and embedded documents it raises:

| Code | Here |
|---|---|
| `input.repaired` | The compound file, or a stream of it, is damaged and was read as far as it could be; a presentation's chain of edits was found by search (both in one warning where both happen); a Word document's character locations that run past 4294967295, the last position the file can state, end there, where its file information block's counts of the stories' characters add up to it or more (one warning for the document, with how many); a workbook's cell that more than one record of its sheet writes (a record of text, a number, a truth value, an error or a formula; the records of empty cells, which hold only a format, are not looked at for this) is read from its first record that shows text, or its first where none does, with that record's entry (`Options.Cells`), and the records left out are counted, in one warning for the document; a workbook's formula whose record states no result that can be read, against [MS-XLS] 2.5.133 (`FormulaValue`), is read as written, its cell showing nothing, and counted by kind, in the same warning: one that states a result of text with no `String` record after it, before the next formula or the end of the sheet ("2 formulas state a result of text and no String record follows them"), and one that states a result of no kind the format has, the byte that names the kind being other than 0 to 3 ("1 formula states a result of no kind the format has (a number, text, a truth value, an error or the empty string)"); no result is made up, and with `Options.Cells` the cell keeps its formula in an entry with no type and no value, as a cell that shows nothing; a sheet that breaks off after such a formula is said to be cut off (`part.failed`), not to lack the record; a record of a sheet that gives no cell is passed over and counted by kind, in the same warning: a `String` record where no formula awaits one, against [MS-XLS] 2.4.268 (the formula before it states a result that is not text, or has had its `String` record, or there is none: "1 String record follows no formula that awaits its result of text"), and a record of a cell that is shorter than the part every record of its kind has, so that no cell can be read from it (`Number` under 14 bytes, `RK` and `LabelSst` under 10, `MulRk` under 12, `BoolErr` under 8, `Label` and `RString` under 9, or under 8 in a workbook of Excel 5 or 95, `Blank` under 6, `MulBlank` under 8, and a `Formula` record under the 14 bytes that hold its cell and its result: "2 records of cells are shorter than the part every record of their kind has"); the text and the tables are those the workbook has without the record; a record that the end of the stream cuts is not counted, as the sheet is then said to be cut off (`part.failed`); a date that is not a date that can be read, kept as written and never made into another date: of a Word document's comments or tracked deletions, kept on their notes (one warning on the body, and one on the stored part for the notes of building blocks, with their number: "2 dates of comments or of tracked deletions are not dates that can be read; they are kept as written in the notes' Attrs["date"]", word for word as go-fast-rtf says it); of a presentation's comments (one warning on the slide: "1 date of a comment is not a date that can be read; it is kept as written in the note's Attrs["date"]"); of the properties, kept in `Metadata.Extra` (on the document: "the PIDSI_LASTSAVE_DTM of the summary information is not a date that can be read; it is kept as written in Metadata.Extra["modified"]"), or, for a custom property, in its block ("1 date of a custom property is not a date that can be read; it is kept as written in the property's block"); of a pivot cache, kept in its table (on the stored part: "2 dates of pivot caches are not dates that can be read; they are kept as written in the caches' tables") |
| `input.stream_damaged` | A stream other than the main one, or a structure of a Word 6/95 document's one stream (its piece table, its macro table), could not be read to its end, and what was read of it is used: the properties, a VBA project, an embedded object, a chart, a Word 6/95 document's macros; one warning names them all ("2 streams could not be read to their end (the property stream SummaryInformation, Workbook)") |
| `input.unread_content` | Content of a kind that is not read; the message is go-fast-core's `UnreadContentMessage`, as in every library (each kind with how many, in the singular or the plural, the most numerous first: "2 objects in speaker notes, 1 audio or video clip"): dialog sheets, formulas that cannot be turned back into text, the text boxes of Excel 5/95, the sounds and videos of a presentation ("audio or video clip", as go-fast-ooxml names a clip on a slide), what its notes pages show besides text and tables ("picture in speaker notes", "chart in speaker notes", "object in speaker notes", "audio or video clip in speaker notes", word for word as go-fast-ooxml names them; a sound or video that notes pages show and no slide does is counted there and not among the presentation's, as go-fast-ooxml counts a clip once where it is shown; one shown nowhere is counted once), the drop-down lists and check boxes of a Word form whose data cannot be read (their entries, their state; what is chosen is text), a story of a Word 6/95 document's headers that its sections do not name as a header or footer, comment text of a Word 6/95 document whose references cannot be read, a paragraph of a Word 6/95 document that the file says is numbered and that is given without its number ("numbered paragraph (its number)": an outline level's, a heading style's, or a numbered list's where Word was not seen to count it), a Word 6/95 template's AutoText ("AutoText entry (Word 6/95)", each entry its glossary's structures tell apart; where they do not, "AutoText glossary (Word 6/95)", one for the glossary document), the code of a Word 6/95 template's WordBasic macros ("WordBasic macro (its code not read)", "execute-only WordBasic macro (its code not read)"), a workbook's VBA module sheets whose project is not found ("VBA module sheet (its code)"), a VBA module whose source text is empty ("VBA module with no source text (its compiled code not read)"), an action of a presentation counted in `input.active_content` whose target is not text ("action whose target is not text", as go-fast-pdf counts a Launch action's: one that runs a macro or a program with no `MacroNameAtom`, or a link to a file whose address the presentation does not keep; a shape counts once whatever its click and mouse-over do), an embedded equation not read as text. Not counted: form drop-downs and check boxes in Word 6/95 documents, and the formulas of a pivot cache's calculated fields |
| `input.decrypted` | The file was encrypted and has been decrypted; `Metadata.Encrypted` is set. The message names the scheme and which password opened it |
| `input.active_content` | A VBA project, a workbook's VBA module sheets whose project is not found, macro sheets, a Word 6/95 template's WordBasic macros (each counted), a click action of a presentation that starts a program, opens a file or runs a macro ("Hyperlink to: Other File" and "Other PowerPoint Presentation", `ppaction://hlinkfile` and `ppaction://hlinkpres` in a .pptx file; its address is still given as the link's on text) or runs a verb of an embedded object (an OLE action, `ppaction://ole`), counted once per link (a link written in several runs with the same action is one), once per shape whatever its click and mouse-over do, and once for an action of a master however many slides show it, as go-fast-ooxml counts them; what it would run is read as text (see Macros: "read as text into the stored part"), and one whose target is not text is its own kind ("action that starts a program, opens a file or runs a macro named by other than text", as go-fast-pdf words a Launch action's), a form field of a Word document that runs a macro when it is entered or left (the macros named on its code's note; "field that runs a macro", once for the field however many it names), an ActiveX control ("ActiveX control", as go-fast-rtf counts `\objocx` and go-fast-ooxml a part of an `activeX` folder): an object of a Word document (a storage of `ObjectPool`) whose `ObjInfo` stream says it is one (`fOCX`), whether a `CONTROL` or `HTMLCONTROL` field shows it or not (the field is not counted again), an object of a workbook whose `Obj` record says it is one (`FtPioGrbit.fCtl`), or an `ExControlContainer` of a presentation's list of objects; its code is not in the file, and its state is handed on as an embedded file, a `PRINT` field of a Word document, which sends its code to the printer when the document is printed (by its type number, 0x30, or its first word; "field that sends code to the printer"; its code is the field's note), a `DDE` or `DDEAUTO` field of a Word document (known as the fields of `input.external_reference` are), a `MACROBUTTON` field, which runs a macro when clicked (known the same way; "field that runs a macro", as a form field with macros is, as go-fast-ooxml and go-fast-rtf count it and as go-fast-odf counts a `text:execute-macro` field; its code, which names the macro, is the field's note), a `HYPERLINK` field whose address is `javascript:` or `vbscript:`, which runs a script when followed (read by go-fast-core's `fieldcode.ScriptLink`, where the file stores a type number only if it is HYPERLINK's; "address that runs a script (javascript:, vbscript:)", as go-fast-html counts such a link; the address is the link's, `Span.Href`); nothing is run. One warning names them all, worded by go-fast-core's `ActiveContentMessage` with the kinds go-fast-ooxml names: "1 VBA project (macros) (read as text into the stored part), 2 DDE fields, which ask another program for data; none of it is run" |
| `input.external_reference` | A linked object or file; a picture linked to a file or an address (in a presentation, not one on a notes page: speaker's notes are text; in Word, a shape's picture that is the result of an `INCLUDEPICTURE` field is counted once, with the field); in a Word document, an `INCLUDEPICTURE`, `INCLUDETEXT`, `INCLUDE`, `LINK` or `IMPORT` field, a `DATABASE` field (the result of a query of a database or another data source) or an `RD` field (a file a table of contents or an index takes in; neither has a known type number, so the first word decides) (a `LINK` field whose object is itself a linked object is counted once). A field of a Word 97-2003 document is known by the type number the file stores where it begins, in any language its instruction is written in (`INCLUREIMAGE` of a French Word is `INCLUDEPICTURE`); where the file stores no known type, by the first word of its instruction, read as go-fast-core's `fieldcode` reads it. Nothing is fetched. The message is go-fast-core's `ExternalReferenceMessage`, as in every library ("3 references to files or addresses outside the document; nothing was fetched"); the number is of the places that refer outside |
| `image.as_stored` | With `ImagesData`: an image that the document turns or mirrors, or a JPEG of four inks, is given as it is stored, as its format is not decoded here, it is damaged, or a limit leaves no room for it ("The data of a picture", above) |
| `text.unmapped_glyphs` | Characters that Unicode, the code page or a symbol font has nothing for |
| `text.control_characters_removed` | Control characters with no meaning as text were removed; the message says how many, in go-fast-core's words (`ControlCharactersRemovedMessage`), and from what: the text of the part it is on, "names and values" for what a part gives beside its text (a document variable, a macro's name, a pivot cache's items), "the building blocks" for a template's AutoText, and on the document "the document properties" and, for a workbook, "the shared strings and the sheets' names". Only text that is given is counted, as `text.c1_read_as_windows_1252` says. A code point from U+0080 to U+009F is not removed and not counted here (`text.c1_read_as_windows_1252`) |
| `text.c1_read_as_windows_1252` | Severity `warning`. Code points from U+0080 to U+009F were read as the windows-1252 characters of their values (U+0080 as the euro sign, U+0092 as the right single quotation mark; U+0085 is the ellipsis, not a line end and not white space), and those of the five values windows-1252 leaves undefined (U+0081, U+008D, U+008F, U+0090, U+009D) were replaced by U+FFFD: the rule of the series (go-fast-core's README, Text conventions), by go-fast-core's `clean` and `blocktext`. None is removed. The message, go-fast-core's `C1ReadAsWindows1252Message`, gives both counts, and says from what as `text.control_characters_removed` does. Such a code point is one the file writes as a character of two bytes (a Word 97 to 2003 document's text, a presentation's `TextCharsAtom`, a workbook's string), or as the low byte of one (a presentation's `TextBytesAtom`, a workbook's string of one byte to a character), or the one a byte stands for in a code page that gives it no character (a Word 6/95 document's text, a property's value, the code of a VBA module). **Not counted, as it is what the file holds:** a byte 0x80 to 0x9F of a Word 97 to 2003 document's text of one byte to a character, which is windows-1252 ([MS-DOC] 2.9.73) and is read as its character; only the five bytes windows-1252 leaves undefined are U+FFFD there, and counted. **Only text that is given is counted, where it is given**, as in go-fast-odf: what a limit leaves out is not (a paragraph that does not fit, the rows of a table past the cut, the cells of a sheet that no table gives), and of a text cut at its bound (a field's code, a property's value or name) only the part given is. A level's label of a Word list is counted for each label given that is written from it (a level no item shows, and an item that gives no block, count nothing), the name of a comment's author with its comment, the text a slide takes from its master on each slide that gives it. A shared string of a workbook, and a sheet's name or a name of an external workbook, is counted once for the document, where a cell or a formula that is given first gives it; one that none gives is not counted. **Counted though the blocks may not hold it:** text that cleaning left nothing of, for which no block is given; a number format's code, where the workbook's formats are read; a custom property's name and value, when the file is opened, where the text limit leaves the block out; and the texts of a chart that gives a block, where the limit cuts its table (what the chart takes from cells is counted with the cells). **Not counted, though read by the same rule:** a name or an address kept through go-fast-core's bounded functions alone (`clean.Label`, `clean.Name`, `clean.Address`, which give no count): the name of a stream or a storage in a message, of an embedded file, of a slide's table (its group's name), and the address a shape of a slide or a field of a Word document links to |
| `text.numbering_format_unknown` | Severity `warning`. Label numbers of a Word document were written in decimal because go-fast-core's `numbering` does not write their format: the label of a list item (a level whose format code is such as 45, `hebrew1`), and the number of a footnote or an endnote. Each number has its value; the label is not the one the document shows. Only the numbers of labels given are counted: not those of an empty item, which gives no block, or of a note with no text. One warning on the body (on the stored part for a template's building blocks); the message, worded by go-fast-core's `numbering.UnknownFormats` as in every library, gives the count for each format by its name: "3 label numbers in the numbering format "hebrew1" were written in decimal, as the format is not known" |
| `text.tracked_changes` | A Word document has tracked changes |
| `structure.heading_level_clamped` | Headings deeper than six levels |
| `table.region_split` | Areas of a sheet too thinly filled to be tables are given as cells |

## Using it

```go
doc, err := gofastmsbin.ExtractFile(ctx, "report.doc", nil)          // a whole file

f, err := gofastmsbin.Open("ledger.xls", &gofastcore.Options{Password: "sesame"})
defer f.Close()
for _, sheet := range f.Sheets() { ... }                             // listed without being read
for part, err := range f.Parts(ctx) { ... }                          // a sheet or a slide at a time
```

`Extract` and `ExtractFile` give a `gofastcore.Document`. `Open` gives a
`File`: its `Metadata`, its parts one at a time (`Parts`, `Part`) or as a
`Document`, its embedded files (`Children`), and for a workbook its `Sheets`.
`Extractor.MaxCells` bounds the cells kept from a workbook. `Detect` says
which of the three formats a compound file is (`doc`, `xls`, `ppt`, or
nothing) from its directory alone, for a program that has to choose a
library for one: an Outlook message is a compound file too. The exported
declarations are held to `testdata/api.txt` by a test.

When `Extract` fails because its input could not be read, `errors.Is` finds
both `ErrMalformed` and the reader's own error; when the context is done, the
error is the context's.
The library sets no limit of time of its own: a program sets one by giving
`Extract` a context with a deadline (`context.WithTimeout`), and a service
that reads untrusted files must.

The command prints JSON (the document, a line for each file when there are
several), Markdown, HTML or text:

```sh
go install github.com/go-fast-docs/go-fast-msbin/cmd/gofastmsbin@latest
gofastmsbin report.doc                    # JSON
gofastmsbin -format markdown slides.ppt
gofastmsbin -password sesame -cells ledger.xls
gofastmsbin -rounded ledger.xls  # numbers as the cells show them, not with every digit stored
gofastmsbin -unused-masters template.ppt  # also the masters no slide follows, in the stored part
gofastmsbin -quiet archive/               # every .doc, .xls and .ppt file below a directory
```

It reads the files embedded in a document too: those of the binary formats
with this library, and Office Open XML files (`.docx`, `.xlsx`, `.pptx`) with
[go-fast-ooxml](https://github.com/go-fast-docs/go-fast-ooxml), told apart by their
first bytes. The library itself imports the standard library and go-fast-core
only; a program that uses it decides what reads embedded files, through
`Options.Child`.

`-spans` reports bold, italic and the like, and links, as spans; it is on for
Markdown and HTML, which write them, unless `-spans=false` is given. `-emphasis=false`
leaves the formatting out of Markdown and HTML, and out of Markdown the escapes of characters that
would be read as markup within a line, and keeps the links. `-images files`
saves the pictures to files, which Markdown, HTML and JSON (`src`) link to: in the
folder `-images-dir` names, which stands for `-images files`, or beside the
output, `report.images` for `-o report.md`. A picture has one file, named
after its bytes, and nothing in the folder is ever replaced (go-fast-core's
README, Images). A picture with no file and no address of the web is the
comment `<!-- image -->` in Markdown, with its alternative text on the next
line, as a link where the picture stands in one.

What a file may cost is bounded (`Options.Limits`; a limit of `0` is the
default, `-1` none). `Limits.MaxDecodedBytes` (`-max-decoded-bytes`, 2 GiB)
is the decompressed bytes read from a file and the files embedded in it:
here the macro code and the pictures a file keeps compressed, and the
embedded files written out to be read. `Limits.MaxTextBytes`
(`-max-text-bytes`, 256 MiB and 8 times the size of the file)
is the text a document and the files embedded in it may hold (Warnings, above).
The text that drawings draw is held against `Limits.MaxTextBytes` before it
is known whether, and where, the document gives it, so that what is held
of such text never grows past the limit; what is let go is said by
`limit.exceeded`.

`-timeout` is the longest one file may take, with the files embedded in it
(a duration such as `10s`; 30s by default, `0` for no limit): one that takes
longer fails with a line that names it and the limit, nothing of it is
written, and the next is read.
The default comes from measurement: on a Raspberry Pi 4 with 2 GB the slowest
legitimate file that fitted in its memory took 23.8 s beside other work; a PDF
report of 423 MB, read there with `GOMEMLIMIT=1000MiB`, took 36.7 s and needs
a longer `-timeout` on such a board.

What is written for a file is held until the file is read, so that one that
fails or takes too long leaves no part of a document: the first 64 MiB in
memory, a larger output in a temporary file. `-timeout 0` writes it as it is
read.

## Layout

| Path | Content |
|---|---|
| `extract.go`, `file.go` | The public entry points: `Extract`, `ExtractFile`, `Extractor`; `Open` and `File`, for a part at a time |
| `cmd/gofastmsbin` | The command: JSON, Markdown, HTML or text for files and directories; embedded Office Open XML files read with go-fast-ooxml; files of other formats are listed only (the umbrella command `gofast` of [go-fast](https://github.com/go-fast-docs/go-fast) reads them) |
| `internal/xls` | The Excel reader: records, shared strings, cell formats, sheets, formulas, lists, shapes, charts |
| `internal/doc` | The Word reader: pieces, properties, styles, lists, tables, notes, fields, text boxes, pictures; Word 6/95 |
| `internal/ppt` | The PowerPoint reader: edits and the persist directory, masters and their text styles, slides, shapes, text, notes, comments |
| `internal/ptg` | Compiled formulas back to text |
| `internal/officeart`, `internal/media` | The drawing layer the three formats share: shapes, their properties, pictures |
| `internal/chart` | A chart's data as a caption and a table |
| `internal/grid` | The cells of a sheet into table blocks, as go-fast-ooxml does it |
| `internal/crypt` | The three schemes of encryption: a password checked, and the keys it gives |
| `internal/oleps` | Property sets: the document's properties |
| `internal/stored` | The stored part that the source of VBA modules goes to |
| `internal/embed` | Embedded objects, handed on as files |
| `internal/mtef` | Equations of the Equation Editor and MathType (MTEF 2, 3 and 5), written in UnicodeMath |
| `internal/unit`, `internal/warn` | What the readers of the three formats share: the stream they read from, a part's result, the wording of bounds and repeated warnings |
| `internal/numtext` | A number the file stores, written as text: a cell's stored value, a number of a property set |
| `internal/detect` | What a file is: format, generation, encryption |
| go-fast-core's `cfb`, `charset`, `clean`, `blocktext`, `symbol`, `label`, `numbering`, `vba`, `numfmt`, `fieldcode`, `envelope`, `oleobject`, `inflate`, `order`, `headercode` | What the go-fast libraries share, imported: compound files (the container of all three formats), code pages, the text conventions of the shared model, a block's text built with its spans, symbol fonts, list labels, the counting of Word's numbered lists, the source of VBA modules, number formats, the type of a Word field and what it refers to or runs, what protects an encrypted file, what an embedded object holds, deflate streams (compressed pictures and a presentation's compressed embedded objects), the order of a slide's shapes, the code of a sheet's page headers and footers |
| `internal/msbintest` | Test harness: writers of property sets, workbooks, Word documents and presentations, and of the three schemes of encryption; the corpus manifest |
| `testdata/oracle_shared.py`, `oracle_xls.py`, `oracle_lo.py`, `oracle_crypt.py` | What olefile and olevba read of each corpus file, what xlrd reads of each workbook and what LibreOffice shows of it, for the tests that compare the library with them; and LibreOffice opening, with a password, what the test writer encrypts |
| `testdata/corpus-dev.json`, `testdata/corpus-heldout.json`, `testdata/fetch.py` | Manifest of 2,550 real files from the test suites of Apache POI, Apache Tika and LibreOffice, from data.gov.uk and from Govdocs1, Word 6/95 files of the Microsoft Software Library's application notes and one of the Wolfram Library Archive, and the script that downloads them. The files are not in the repository. One file in five is held out by its hash, scored and never looked at; the Word 6/95 files of the application notes and of Wolfram's archive are all development files. The manifest is one file per set, so that reading the development files' entries never shows a held-out file's name, and the files are in one tree per set, `testdata/corpus/dev/<source>/` and `testdata/corpus/heldout/<source>/`, so that listing the development files never shows one either |
| `testdata/gen/fixtures.py` | Workbooks of known content, written by xlwt into `testdata/corpus/fixtures/` (not in the repository), each but one with an `.xlsx` twin of the same content written by openpyxl; the documents this library must make of them (`testdata/gen/expected/`), written from that content and not from the library's output; and the size and SHA-256 of each file (`testdata/gen/manifest.json`). The script makes the same bytes on every run; CI runs it, with the versions pinned in `testdata/gen/requirements.txt`, and checks that what is committed is what it writes |
| `bench` | The baselines of the tools in use today (`baseline.md`), measured before the library read any file, and [`comparison.md`](bench/comparison.md): the library beside them on the same files (`compare.py`). On the large files it takes 0.08 s (`.doc`), 0.01 s (`.ppt`) and 0.10 s (`.xls`, against calamine's 0.22 s and LibreOffice's 3 to 8 s); on the corpus it reads more workbooks than xlrd or calamine (1,076 of 1,111) |

## Running the tests

```sh
go test ./...
python3 -I testdata/gen/fixtures.py && go test -run TestGeneratedFixtures -v .   # needs xlwt and openpyxl
GOFASTOOXML_SRC=../go-fast-ooxml go test -run TestGeneratedTwins -v .           # each .xls against its .xlsx twin, read by go-fast-ooxml's command
python3 testdata/fetch.py && go test -run TestCorpus -v .   # the corpus, and what it is made of
python -I testdata/oracle_shared.py testdata testdata/corpus/oracle-shared.jsonl   # needs olefile and oletools
go test -run TestSharedAgainstOracles -v .
python -I testdata/oracle_xls.py testdata testdata/corpus/oracle-xls           # needs xlrd
python3 testdata/oracle_lo.py testdata testdata/corpus/oracle-lo-xls          # needs LibreOffice; contained
python3 testdata/oracle_lo.py testdata testdata/corpus/twins-xls --twin       # each workbook as .xlsx
python3 testdata/oracle_lo.py testdata testdata/corpus/twins-doc --twin --format doc
python3 testdata/oracle_lo.py testdata testdata/corpus/oracle-lo-doc --text --format doc
go test -run 'TestDocTwins|TestDocTextAgainstLibreOffice' -v .
python3 testdata/oracle_lo.py testdata testdata/corpus/twins-ppt --twin --format ppt
go test -run 'TestPptTwins|TestEquationTwins' -v .
go test -run 'TestCellsAgainstXlrd|TestShownAgainstLibreOffice|TestTwins|TestFormulasAgainstTwins' -v .
go test -run '^$' -bench Large .                                               # needs bench/baseline.py generate
go test -run '^$' -bench Corpus .                                              # every file of a format, as a batch
../bench-env/.venv-ooxml/bin/python bench/compare.py                           # the library beside the baseline's tools; LibreOffice contained
go test -run 'TestSoak|TestAllocationBudgets' -v .                             # the whole corpus four ways; what the large files allocate
go test -run TestWorkbookRegions -v .                                          # every workbook read both ways: its stream in memory, a sheet at a time
go run ./cmd/gofastmsbin file.doc
GOFAST_MSBIN_LIBREOFFICE=1 go test -run TestEncryptedWordAgainstLibreOffice . # LibreOffice opens what the test writer encrypts; contained
```

Tests that need the corpus or the Python comparison tools skip themselves when
those are absent; so do the generated fixtures, unless `GOFASTMSBIN_FIXTURES`
is `require`, as in CI.

## Licence

MIT. The corpus files keep their own licences, recorded per file in
`testdata/corpus-dev.json` and `testdata/corpus-heldout.json`.
