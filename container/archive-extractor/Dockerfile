FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS builder

# mailcap provides /etc/mime.types; Go's mime package reads it at runtime
# for extensions outside DetectContentType's explicit table (ADR-013 A4).
RUN apk add --no-cache mailcap

WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /archive-extractor .

# distroless/static: CA certificates and tzdata maintained upstream, a
# non-root user, /tmp, and a Debian package DB that vulnerability scanners
# understand — none of which scratch has. No shell, no libc.
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=builder /etc/mime.types /etc/mime.types
COPY --from=builder /archive-extractor /archive-extractor
# About twice what the extractor holds at once with the largest dictionary that
# MAX_DECODER_MEMORY_BYTES allows by default (2.6 GiB). Go collects earlier near
# this limit, but a single large allocation can still pass it. Raise both together.
ENV GOMEMLIMIT=5GiB
EXPOSE 8080
ENTRYPOINT ["/archive-extractor"]
