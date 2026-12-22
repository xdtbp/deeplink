package dsnative

import (
	"context"

	"github.com/egoist/mygo"
)

const pluginID = "dsnative"

// Call invokes the Android native helper plugin compiled into the app.
func Call(ctx context.Context, method string, args map[string]any, out any) error {
	return mygo.Native(pluginID).Call(ctx, method, args, out)
}
