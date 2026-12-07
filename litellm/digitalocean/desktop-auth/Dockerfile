FROM node:22-alpine
WORKDIR /app
COPY server.js tools.json ./
USER node
EXPOSE 3100
CMD ["node", "server.js"]
