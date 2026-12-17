package httpx

import (
	"bytes"
	"errors"
	"io"
)

var errTrailing = errors.New("trailing data after JSON value")

func bytesReader(b []byte) io.Reader { return bytes.NewReader(b) }
