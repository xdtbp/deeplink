// Package localasr wraps sherpa-onnx offline speech recognition on Android.
package localasr

// Engine runs offline ASR with a downloaded sherpa-onnx model.
//
//mygo:native
type Engine interface {
	// Transcribe decodes a 16 kHz mono 16-bit WAV and returns its text.
	Transcribe(modelId string, modelDir string, wav []byte) (string, error)
	// Reset releases the loaded model.
	Reset() error
}
