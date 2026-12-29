FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js security.js scenarios.js terminal.html admin.html ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
