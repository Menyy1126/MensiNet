FROM debian:bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ make ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    && cmake --build build -j2 --target tcp_server_epoll

FROM debian:bookworm-slim
RUN groupadd --gid 1000 mensinet-shared \
    && useradd --create-home --uid 10001 --groups mensinet-shared mensinet
WORKDIR /app
COPY --from=builder /src/build/tcp_server_epoll /app/tcp_server_epoll
RUN mkdir -p /app/received_files /data/moderation \
    && chown -R mensinet:mensinet /app \
    && chmod 2770 /app/received_files \
    && chown mensinet:mensinet-shared /data/moderation \
    && chmod 2770 /data/moderation
ENV MENSINET_BAN_FILE=/data/moderation/bans.json
USER mensinet
EXPOSE 9000
CMD ["/app/tcp_server_epoll", "9000"]
