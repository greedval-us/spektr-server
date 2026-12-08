FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/ ./src/
COPY migrations/ ./migrations/
COPY proto/ ./proto/
RUN mkdir -p /app/sessions && chown node:node /app/sessions && chmod 700 /app/sessions
ENV NODE_ENV=production
USER node
EXPOSE 3000 50051
CMD ["node", "src/main.js"]
