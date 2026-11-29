# WAlLY WebTransport relay — multi-stage build for Fly.io.
FROM rust:1-bookworm AS build

# aws-lc-rs build needs cmake; perl/make come preinstalled in the rust image.
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*

WORKDIR /src
# Copy the manifest first so dependency compilation is cached.
COPY server/Cargo.toml ./
RUN mkdir -p src && echo "fn main() {}" > src/main.rs && cargo build --release

# Now the real source (deps already cached in /usr/local/cargo).
COPY server/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/wally-server /usr/local/bin/wally-server

ENV WALLY_PORT=4443 \
    WALLY_HTTP01_PORT=8080

EXPOSE 4443/udp 8080/tcp
ENTRYPOINT ["/usr/local/bin/wally-server"]
