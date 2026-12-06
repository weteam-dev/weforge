package main

import (
	"encoding/json"
	"log"
	"net"
	"net/http"
	"os"
	"time"
)

func health(status string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]string{"status": status})
	}
}

func main() {
	port := os.Getenv("RUNNER_PORT")
	if port == "" {
		port = "3002"
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", health("ok"))
	mux.HandleFunc("GET /readyz", health("ready"))

	server := &http.Server{
		Addr:              net.JoinHostPort("127.0.0.1", port),
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("Runner listening at http://%s", server.Addr)
	log.Fatal(server.ListenAndServe())
}
