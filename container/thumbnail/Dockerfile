# libvips needs runtime + headers, and govips needs cgo, so we cannot use a
# scratch base. Use Debian slim to share the same libvips between build and
# runtime stages.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS builder

# libvips development headers for cgo build.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libvips-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=1 GOOS=linux go build -ldflags="-s -w" -o /thumbnail .

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

# libvips42 is the runtime shared library; ca-certificates needed for HTTPS to R2.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libvips42 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /thumbnail /thumbnail
# A second layer behind the format check in source/: libvips refuses the
# loaders it marks as unsafe for untrusted input, SVG and PDF among them.
ENV VIPS_BLOCK_UNTRUSTED=1
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/thumbnail"]
