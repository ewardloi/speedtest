FROM rust:1-alpine AS build

RUN apk add --no-cache musl-dev

WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY web ./web

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked \
 && cp target/release/speedtest /speedtest

FROM scratch
COPY --from=build /speedtest /speedtest
USER 65532:65532
ENV PORT=8080
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=3s --retries=3 \
  CMD ["/speedtest", "-healthcheck"]

ENTRYPOINT ["/speedtest"]