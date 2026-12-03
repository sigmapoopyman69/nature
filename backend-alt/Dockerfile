FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PORT=14497
ENV SERVER_PORT=14497

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY index.js chat.js ./

EXPOSE 14497

CMD ["node", "index.js"]
