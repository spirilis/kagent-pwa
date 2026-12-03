# syntax=docker/dockerfile:1

# Multi-platform image (linux/amd64, linux/arm64) without QEMU: every RUN happens on the builder's native
# platform. The UI is platform-independent, so it is built once; Go cross-compiles for each target.
#
#   docker build --platform linux/amd64,linux/arm64 --build-arg VERSION=0.1.0 -t <registry>/kagent-pwa:0.1.0 .
FROM --platform=$BUILDPLATFORM node:24-alpine AS ui
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY web/ ./
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
COPY --from=ui /web/dist/app ./web/dist/app
ARG TARGETOS TARGETARCH VERSION=dev
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/kagent-pwa ./cmd/kagent-pwa

# No RUN steps below this line, so nothing executes under the target arch.
FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/kagent-pwa /kagent-pwa
EXPOSE 8080 9090
USER 65532:65532
ENTRYPOINT ["/kagent-pwa"]
