#!/bin/sh
# Respaldo diario (cron 03:30 en el droplet). Guarda 14 días.
#   - BD de LiteLLM (claves virtuales, gasto)
#   - MongoDB de LibreChat (usuarios y conversaciones de CeBasic Agent)
#   - Memoria del equipo de CeBasic Agent Desktop (SQLite de desktop-auth)
set -e
cd /opt/litellm
mkdir -p backups
docker compose exec -T litellm-db pg_dump -U litellm litellm | gzip > "backups/litellm-$(date +%F).sql.gz"
docker compose exec -T mongodb mongodump --archive --gzip --db LibreChat > "backups/librechat-$(date +%F).archive.gz"

# Memoria del equipo: VACUUM INTO saca una copia consistente aunque desktop-auth la esté usando.
# No es fatal: si la base aún no existe (o desktop-auth no corre) se avisa y se sigue.
MEMORIA_JS='
const fs = require("node:fs");
const src = "/data/memoria.db";
const out = "/data/memoria-backup.db";
if (!fs.existsSync(src)) process.exit(3);
fs.rmSync(out, { force: true });
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(src);
db.exec("PRAGMA busy_timeout = 5000");
db.prepare("VACUUM INTO ?").run(out);
db.close();
'
docker compose exec -T desktop-auth node --no-warnings -e "$MEMORIA_JS" \
  && docker compose cp desktop-auth:/data/memoria-backup.db "backups/memoria-$(date +%F).db" \
  || echo "backup.sh: sin respaldo de la memoria del equipo (aún no existe o desktop-auth no corre)" >&2

find backups -name 'litellm-*.sql.gz' -mtime +14 -delete
find backups -name 'librechat-*.archive.gz' -mtime +14 -delete
find backups -name 'memoria-*.db' -mtime +14 -delete
