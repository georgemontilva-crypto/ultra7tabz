# Ultra 7Tabz: reportes de laboratorio + verificador de productos

Réplica de la página de reportes de laboratorio de ultra7tabz.com, con:

- **Página pública** (`/`): el mismo contenido de la web original, con los productos y sus reportes PDF.
- **Verificador** (`/verify`): el cliente raspa la etiqueta, escribe el código y la web le dice si el producto es auténtico. Cada código tiene un número máximo de consultas (5 por defecto).
- **Panel de administración** (`/admin`):
  - Productos y categorías: crear, editar, ocultar, ordenar, subir foto y **subir o reemplazar los PDFs del laboratorio** (hasta dos reportes por producto, cada uno con el nombre del laboratorio y su número de lote).
  - Códigos: importar en lote (.txt/.csv, un código por línea), buscar un código, ver su historial, reiniciar, bloquear o eliminar, exportar un lote a CSV.
  - Ajustes: máximo de consultas por código, correo de soporte, administradores y cambio de contraseña.

Stack: Node.js 20+, Express, EJS y PostgreSQL. Las fotos y los PDFs se guardan en la base de datos, así que no hace falta un volumen de disco.

> ⚠️ **Los códigos de verificación no se suben a este repositorio** (es público). Se cargan desde el panel en **Códigos → Importar**.

## Publicar en Railway

1. En Railway: **New Project → Deploy from GitHub repo →** `georgemontilva-crypto/ultra7tabz`.
2. En el mismo proyecto: **+ New → Database → PostgreSQL**.
3. En el servicio de la web, pestaña **Variables**, agrega:
   | Variable | Valor |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `SESSION_SECRET` | un texto largo y aleatorio |
   | `ADMIN_EMAIL` | correo del primer administrador |
   | `ADMIN_PASSWORD` | contraseña (mínimo 8 caracteres) |
   | `NODE_ENV` | `production` |
   | `ADMIN_TIMEZONE` | opcional, por ejemplo `America/New_York` |
4. **Settings → Networking → Generate Domain** (o conecta `ultra7tabz.com` en *Custom Domain*).
5. Entra a `/admin`, inicia sesión y en **Códigos** importa el archivo de códigos.
6. En **Ajustes**, escribe el correo de soporte que verán los clientes.

En el primer arranque se crean las tablas y se cargan los 5 productos Akuamma Complex con sus fotos y sus dos reportes de laboratorio cada uno (carpeta `seed/`).

> El catálogo de `seed/` tiene una versión (`CATALOG_VERSION` en `src/db.js`). Si se cambia esa versión, el siguiente despliegue **borra todos los productos, categorías, fotos y PDFs** de la base de datos y carga los de `seed/`. Los códigos de verificación, administradores y ajustes no se tocan.

## Desarrollo local

```bash
npm install
cp .env.example .env   # y edita los valores
export $(grep -v '^#' .env | xargs)
npm run dev            # http://localhost:3000
```

Importar códigos por consola (opcional, alternativa al panel):

```bash
npm run import-codes -- codigos.txt "Producción abril 2026"
```
