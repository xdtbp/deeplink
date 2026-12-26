module github.com/xdtbp/deeplink-mygo

go 1.27.3

require (
	github.com/egoist/mygo v1.0.0-beta.14
	github.com/gen2brain/folio v0.0.0
	github.com/go-fast-docs/go-fast-core v0.15.0
	github.com/go-fast-docs/go-fast-msbin v0.0.0
	golang.org/x/net v0.59.0
	golang.org/x/text v0.43.0
)

replace github.com/gen2brain/folio => ./third_party/folio

replace github.com/go-fast-docs/go-fast-msbin => ./third_party/go-fast-msbin

require (
	github.com/cloudflare/circl v1.6.2 // indirect
	github.com/ebitengine/purego v0.11.1 // indirect
	github.com/go-text/typesetting v0.3.5 // indirect
	golang.org/x/crypto v0.57.0 // indirect
	golang.org/x/image v0.46.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
)
