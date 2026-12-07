FROM ubuntu:resolute-20261123 AS compiler
USER root
ARG BUILD_JOBS=2
COPY build/IDR-apt-sh build/IDR-buildvar-sh build/IDR-build-base-sh build/IDR-build-client-sh /root/hazx/
COPY build/tools/ /root/hazx/tools/
COPY build/patches/ /root/hazx/patches/
COPY build/src/ /root/hazx/extra/
RUN bash /root/hazx/IDR-build-base-sh && bash /root/hazx/IDR-build-client-sh

FROM ubuntu:resolute-20261123 AS runtime
USER root
RUN --mount=type=bind,source=build,target=/tmp/hmengine-flow-init,readonly \
    bash /tmp/hmengine-flow-init/IDR-imginit-sh
COPY --from=compiler /out/sing-box /flow_client/bin/sing-box
COPY --from=compiler /out/flow-check /flow_client/bin/flow-check
COPY --from=compiler /out/licenses/ /flow_client/licenses/
COPY --from=compiler /out/components.json /flow_client/components.json
COPY --chmod=0755 build/IDR-client-sh /flow_client/bin/client.sh
COPY --chmod=0755 build/IDR-healthcheck-sh /flow_client/bin/healthcheck.sh
COPY build/etc/client.jq /flow_client/etc/client.jq
LABEL org.opencontainers.image.title="HMengine-Flow Client" \
      org.opencontainers.image.version="client-1.2-r0"
ENV TZ=Asia/Shanghai
WORKDIR /flow_client
EXPOSE 2079/tcp 2080/tcp
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["/flow_client/bin/healthcheck.sh"]
ENTRYPOINT ["/flow_client/bin/client.sh"]
CMD ["run"]
