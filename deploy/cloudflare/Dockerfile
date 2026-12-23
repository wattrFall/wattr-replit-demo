# Only finished files go in; `npm run build:tester` makes them.
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --chown=node:node image/ ./
USER node
EXPOSE 8080
CMD ["node", "--enable-source-maps", "server/index.mjs"]
