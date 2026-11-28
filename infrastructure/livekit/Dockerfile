FROM --platform=$BUILDPLATFORM golang:1.26.11-alpine3.24@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /source
ENV GOTOOLCHAIN=local
ADD --checksum=sha256:3e55849d55ddb01df0407f0896d564d09e9b2b6697be1a827c9f4854e963dbff https://codeload.github.com/livekit/livekit/tar.gz/385aa40f9292fe1db8caad87301e4b285b7c198a /tmp/livekit.tar.gz
RUN tar -xzf /tmp/livekit.tar.gz --strip-components=1
RUN --mount=type=cache,target=/go/pkg/mod go get golang.org/x/net@v0.60.0
ARG TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -trimpath -o /out/livekit-server ./cmd/server

FROM livekit/livekit-server:v1.13.11@sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20
USER root
RUN apk add --no-cache 'zlib>=1.4-r0'
COPY --from=build /out/livekit-server /livekit-server
USER 65532:65532
