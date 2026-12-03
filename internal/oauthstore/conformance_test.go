package oauthstore

import (
	"testing"

	"github.com/spirilis/generic-go-mcp/auth"
	"github.com/spirilis/generic-go-mcp/auth/storagetest"
)

var (
	_ auth.Sweeper      = (*Store)(nil)
	_ auth.UserIterator = (*Store)(nil)
)

// generic-go-mcp's storage contract, against PostgreSQL.
func TestConformance(t *testing.T) {
	testConfig(t) // skips without a database
	storagetest.Run(t, func(t *testing.T) auth.Storage { return newTestStore(t) })
}
