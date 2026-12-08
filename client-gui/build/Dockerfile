ARG BUILDER_IMAGE
FROM ${BUILDER_IMAGE} AS core-compiler
USER root
ARG TARGET_OS
ARG TARGET_ARCH
ARG BUILD_JOBS=2
COPY build/versions.json build/IDR-build-client-sh build/patch-core.py build/hmflow_tls.go build/hmflow_dns.go build/hmflow_health.go /workspace/build/
RUN --mount=type=cache,id=hmflow-gui-modules,target=/root/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=hmflow-gui-go-cache,target=/root/.cache/go-build,sharing=locked \
    CORE_ONLY=true bash build/IDR-build-client-sh

FROM ${BUILDER_IMAGE} AS package
USER root
ARG TARGET_OS
ARG TARGET_ARCH
COPY build/ /workspace/build/
COPY package.json README.md LICENSE /workspace/
COPY src/ /workspace/src/
COPY assets/ /workspace/assets/
COPY --from=core-compiler /build/core/ /build/core/
COPY --from=core-compiler /build/licenses/ /build/licenses/
RUN --mount=type=cache,id=hmflow-gui-downloads,target=/build/downloads,sharing=locked \
    mkdir -p /out && python3 build/package.py "$TARGET_OS" "$TARGET_ARCH"
