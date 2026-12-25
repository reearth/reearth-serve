# The Node runtime: docker build -f deploy/docker/Dockerfile -t serve .
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN node scripts/build-node.mjs

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production PORT=8788
WORKDIR /app
COPY --from=build /src/dist/node ./
# A volume mounted here takes over this owner, so SQLITE_PATH can point into it.
RUN mkdir /data && chown 65532:65532 /data
USER 65532:65532
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "bin/start.mjs"]
