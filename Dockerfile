FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8080 \
    SEMANTIC_BROWSER_CHROMIUM=1 \
    SEMANTIC_BROWSER_NO_SANDBOX=1 \
    SEMANTIC_BROWSER_CLOUD=1

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev \
    && npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

COPY . .

EXPOSE 8080

CMD ["node", "bin/mcp.js", "--http", "--cloud"]
