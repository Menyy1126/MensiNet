FROM node:22-alpine AS dependencies
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json server.js auth-store.js ./
COPY public ./public
RUN mkdir -p /app/admin_data /data/received_files /data/moderation \
    && chown -R node:node /app/admin_data \
    && chmod 700 /app/admin_data \
    && chown node:node /data/moderation
ENV MENSINET_BAN_FILE=/data/moderation/bans.json
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "server.js"]
