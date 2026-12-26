FROM node:20-alpine
RUN mkdir -p /sandbox && chown node:node /sandbox
WORKDIR /sandbox
USER node
ENTRYPOINT ["node", "/sandbox/bench.mjs"]
