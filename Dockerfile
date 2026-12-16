# npm pack --pack-destination local
FROM node:22-alpine
# Server and Cellbox only use pipes. Host PTY requires a native addon.
RUN --mount=type=bind,source=local,target=/packages \
    set -eu; set -- /packages/cocell-cli-*.tgz; test "$#" -eq 1; \
    npm install -g --omit=optional --no-audit --no-fund "$1" && \
    npm cache clean --force && cocell --version
USER 1000:1000
ENTRYPOINT ["cocell"]
