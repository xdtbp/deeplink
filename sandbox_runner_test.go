package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestRunnerSandboxDocumentLifecycle(t *testing.T) {
	html := "<!doctype html><html><body><p>sandbox</p></body></html>"
	id := runnerPrepareDocument([]byte(html))
	if id == "" {
		t.Fatal("runnerPrepareDocument returned empty id")
	}
	defer runnerCloseDocument(id)

	req := &http.Request{Method: http.MethodGet, URL: &url.URL{Scheme: "sandbox", Host: id, Path: "/"}}
	rec := httptest.NewRecorder()
	serveRunnerSandbox(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("serveRunnerSandbox status = %d", rec.Code)
	}
	if rec.Body.String() != html {
		t.Fatalf("body = %q", rec.Body.String())
	}

	bad := &http.Request{Method: http.MethodGet, URL: &url.URL{Scheme: "sandbox", Host: id, Path: "/other.js"}}
	recBad := httptest.NewRecorder()
	serveRunnerSandbox(recBad, bad)
	if recBad.Code != http.StatusNotFound {
		t.Fatalf("unexpected path status = %d", recBad.Code)
	}

	if !runnerCloseDocument(id + ".sandbox.localhost") {
		t.Fatal("runnerCloseDocument did not close document")
	}
	recClosed := httptest.NewRecorder()
	serveRunnerSandbox(recClosed, req)
	if recClosed.Code != http.StatusNotFound {
		t.Fatalf("closed document status = %d", recClosed.Code)
	}
}
