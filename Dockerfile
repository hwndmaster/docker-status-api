FROM docker:27.5.1-cli AS docker-cli

FROM node:20-alpine
# `docker compose` updates compose-managed containers (see README). Copied as
# static binaries so the build needs no DNS; Docker 27 still talks to older
# daemons such as Synology's Docker 24.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
