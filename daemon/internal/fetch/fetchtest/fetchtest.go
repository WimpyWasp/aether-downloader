// Package fetchtest starts a loopback TLS "CDN" whose certificate is valid
// for the real allowlisted CDN host names, and returns fetch.Options that
// route those names to it. Tests exercise the production URL allowlist and
// TLS verification unchanged; only the dial target and trust root differ.
package fetchtest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net/http"
	"net/http/httptest"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
)

// Hosts served by the mock CDN.
var Hosts = []string{"i.pximg.net", "static.zerochan.net"}

// NewCDN starts the mock CDN. Close the server when done.
func NewCDN(h http.Handler) (*httptest.Server, fetch.Options) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	tpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "aether test cdn"},
		DNSNames:              Hosts,
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		panic(err)
	}
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	srv := httptest.NewUnstartedServer(h)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	addr := srv.Listener.Addr().String()
	over := map[string]string{}
	for _, host := range Hosts {
		over[host+":443"] = addr
	}
	return srv, fetch.Options{AllowLoopback: true, RootCAs: pool, DialOverride: over}
}
