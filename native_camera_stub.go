//go:build !android

package main

func setupNativeCameraEvents() {}

func openNativeCamera() bool { return false }

func closeActiveNativeCamera() bool { return false }

func nativeCameraOpen() bool { return false }
