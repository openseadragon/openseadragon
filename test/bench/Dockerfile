# Tile bench server. Build from the repository root (the compose file does this):
#   docker build -f test/bench/Dockerfile -t osd-tile-bench .
# Needs a build first: npx grunt build
FROM node:lts-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY test/bench ./test/bench
COPY build/openseadragon ./build/openseadragon
EXPOSE 8100 8101 8102 8103
# BENCH_ARGS adds server options, e.g. "--build baseline=/builds/baseline.js --cert /tls/fullchain.pem --key /tls/privkey.pem"
ENV BENCH_ARGS=""
CMD node test/bench/server.js --origin "h3=https://{host}:8443" $BENCH_ARGS
