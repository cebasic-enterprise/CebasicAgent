FROM node:22-alpine
WORKDIR /app
COPY server.js memory.js voice.js tools.json ./
# /data: memoria del equipo (volumen desktop-auth-data). Es de node para que el volumen
# nombrado, al crearse vacío, herede ese dueño y el servicio pueda escribir.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3100
CMD ["node", "server.js"]
