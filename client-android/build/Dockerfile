ARG BUILDER_IMAGE=hazx/hmengine-flow:android-build-base
FROM ${BUILDER_IMAGE} AS package
USER root
ARG BUILD_VARIANT=debug
ARG BUILD_JOBS=2
ARG GRADLE_OFFLINE=false
COPY . /workspace/
RUN --mount=type=cache,id=hmflow-android-go-modules,target=/root/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=hmflow-android-go-build,target=/root/.cache/go-build,sharing=locked \
    --mount=type=cache,id=hmflow-android-gradle,target=/root/.gradle,sharing=locked \
    bash build/IDR-build-android-sh
CMD ["/bin/true"]
