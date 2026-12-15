// Adapter for the upstream servertest helpers. Only test setup uses the Worker-specific settings API.
package servertest

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"os"
	"testing"

	miniflux "miniflux.app/v2/client"
)

type Server struct {
	URL   string
	admin *miniflux.Client
}

func Require(t testing.TB) *Server {
	url := os.Getenv("WORKER_URL")
	return &Server{url, miniflux.NewClient(url, os.Getenv("ADMIN_USERNAME"), os.Getenv("ADMIN_PASSWORD"))}
}

func (s *Server) NewUser(t testing.TB, password string) *miniflux.User {
	t.Helper()
	user, err := s.admin.CreateUser("test_"+rand.Text(), password, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.admin.DeleteUser(user.ID); err != nil {
			t.Error(err)
		}
	})
	return user
}

func (s *Server) Configure(t testing.TB, id int64, login, service string, enabled bool, password string) string {
	t.Helper()
	user, err := s.admin.UserByID(id)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{
		service + "_enabled":  enabled,
		service + "_username": user.Username,
		service + "_password": password,
	})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPut, s.URL+"/v1/integrations", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth(user.Username, login)
	status, body := Send(t, req)
	if status < 200 || status >= 300 {
		t.Fatalf("Configure %s: %d %s", service, status, body)
	}
	return user.Username
}
