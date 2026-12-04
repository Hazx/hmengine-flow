FROM ubuntu:resolute-20261123 AS compiler
USER root
ARG BUILD_JOBS=2
COPY build/IDR-apt-sh build/IDR-buildvar-sh build/IDR-build-base-sh build/IDR-build-server-sh /root/hazx/
COPY build/patches/ /root/hazx/patches/
COPY build/src/ /root/hazx/extra/
RUN bash /root/hazx/IDR-build-base-sh && bash /root/hazx/IDR-build-server-sh

FROM ubuntu:resolute-20261123 AS runtime
USER root
RUN --mount=type=bind,source=build,target=/tmp/hmengine-flow-init,readonly \
    bash /tmp/hmengine-flow-init/IDR-imginit-sh
COPY --from=compiler /out/sing-box /flow_server/bin/sing-box
COPY --from=compiler /out/licenses/ /flow_server/licenses/
COPY --from=compiler /out/components.json /flow_server/components.json
COPY --chmod=0755 build/IDR-server-sh /flow_server/bin/server.sh
COPY --chmod=0755 build/IDR-cert-sh /flow_server/bin/cert.sh
COPY --chmod=0755 build/IDR-healthcheck-sh /flow_server/bin/healthcheck.sh
COPY build/etc/server.jq /flow_server/etc/server.jq
LABEL org.opencontainers.image.title="HMengine-Flow Server" \
      org.opencontainers.image.version="server-1.0-r1"
ENV TZ=Asia/Shanghai
WORKDIR /flow_server
EXPOSE 8443/tcp
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["/flow_server/bin/healthcheck.sh"]
ENTRYPOINT ["/flow_server/bin/server.sh"]
CMD ["run"]
