# ARCA API

API REST para emitir comprobantes electrónicos con CAE ante ARCA (ex AFIP) desde uno o
varios puntos de venta. Habla directo con WSAA, WSFEv1 y Padrón A5; no pasa por
intermediarios pagos. Cada comercio (tenant) tiene sus propias API keys, CUITs,
certificados y puntos de venta.

Node 22, Fastify, PostgreSQL 16 y Drizzle.

## Levantarla en local

```bash
npm install
cp .env.example .env        # completar DATABASE_URL, API_KEY_MASTER y ENCRYPTION_KEY
npm run db:migrate
npm run dev                 # http://localhost:3000, Swagger en /documentation
```

`ENCRYPTION_KEY` cifra en la base las claves privadas de los certificados (AES-256-GCM).
Se genera con `openssl rand -hex 32` y **no se puede cambiar después** sin perder esas
claves: cada comercio tendría que generar y tramitar un certificado nuevo.

Las variables con sus valores por defecto están en `src/app/config.ts`. Las que conviene
entender antes de producción:

| Variable | Para qué |
| --- | --- |
| `ARCA_DEFAULT_ENVIRONMENT` | `homologation` (servidores de prueba, sin validez fiscal) o `production`. |
| `ALLOW_ARCA_PRODUCTION` | Sin definir, se permite producción solo con `NODE_ENV=production`. En un staging que usa la misma imagen, poné `false`: así no emite facturas reales aunque su base sea una copia de producción. |
| `ARCA_PLATFORM_CUIT` | 11 dígitos sin guiones. En homologación, el CUIT con el que se pidió acceso en WSASS; en producción, el del titular. |
| `API_KEY_MASTER` | Solo sirve para crear comercios y sus keys. Con `NODE_ENV=production` la API no arranca si tiene menos de 32 caracteres o es la de desarrollo. |
| `CORS_ORIGIN` | `none` si solo la llaman servidores (el backend del POS). Para un POS web, la lista de dominios. `*` solo en desarrollo. |
| `TRUST_PROXY` | `1` detrás de Traefik/Dokploy; si no, el rate limit ve la IP del proxy. |
| `FISCAL_LOCK_TIMEOUT_MS` | Cuánto espera una emisión su turno en el punto de venta antes de responder `503 RESOURCE_BUSY` (30 s). |
| `MAX_IN_FLIGHT_EMISSIONS_PER_TENANT` | Emisiones simultáneas por comercio (5); el resto recibe `429` con `Retry-After`. |
| `SMTP_*` | Sin `SMTP_HOST`, en producción `POST /invoices/:id/email` responde `503`. |

## Producción

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

El contenedor corre las migraciones al arrancar. En Dokploy: aplicación tipo Compose,
pegar `docker-compose.prod.yml`, dominio al servicio `api` puerto `3000`, y en
Environment al menos `API_KEY_MASTER`, `ENCRYPTION_KEY`,
`ARCA_DEFAULT_ENVIRONMENT=production` y `ARCA_PLATFORM_CUIT`.

### Cuánto aguanta una réplica

Medido con los recursos del compose (API 2 vCPU / 1 GB, PostgreSQL 1 vCPU / 1 GB) contra
un ARCA simulado; metodología en [loadtest/README.md](loadtest/README.md):

- Solo lecturas: ~400 req/s con p95 de 53 ms.
- Mezcla de 75 % lecturas, 15 % emisiones y 10 % reportes: ~200 req/s, unas 15 facturas/s.
- Por comercio, con ARCA real: de 3 a 10 facturas/s. El límite lo pone ARCA, no la API.

Con el doble de carga no se cae ni duplica numeración, y se recupera sola. Casi siempre
alcanza una réplica. Si no, el primer cuello de botella es PostgreSQL: dale CPU antes de
sumar réplicas.

### Varias réplicas

Funciona sin cambios de código: el lock de numeración por punto de venta, la
idempotencia y el ticket de WSAA viven en PostgreSQL. Hay que:

1. Sacar `container_name: arca_api_prod` del servicio `api` y escalar
   (`deploy.replicas: 3` o `--scale api=3`). Los clientes apuntan al servicio, no a un contenedor.
2. Contar conexiones: cada réplica abre hasta `DATABASE_MAX_CONNECTIONS` +
   `DATABASE_LOCK_MAX_CONNECTIONS` (20 + 10 en el compose). Tres réplicas son 90, cerca
   del máximo de 100 de PostgreSQL.
3. Tener en cuenta que `RATE_LIMIT_MAX` y `MAX_IN_FLIGHT_EMISSIONS_PER_TENANT` se cuentan
   en memoria de cada réplica: con 3, se triplican. La numeración no se ve afectada.
   Si necesitás el límite exacto, dividilo por la cantidad de réplicas.

## De cero a la primera factura

Los ejemplos usan `localhost`. `<MASTER>` es `API_KEY_MASTER`; `<KEY>` es la key del
comercio que se crea en el paso 1.

**1. Crear el comercio y su key**

```bash
curl -X POST localhost:3000/api/v1/tenants -H "x-api-key: <MASTER>" \
  -H "Content-Type: application/json" -d '{"name":"Mi Supermercado","slug":"mi-supermercado"}'
# → { "id": "<TENANT_ID>", ... }

curl -X POST localhost:3000/api/v1/tenants/<TENANT_ID>/api-keys -H "x-api-key: <MASTER>" \
  -H "Content-Type: application/json" -d '{"name":"POS Principal","role":"pos_client"}'
# → { "rawKey": "arca_live_1a2b3c4d_...", ... }
```

`rawKey` se muestra una sola vez. Roles: `admin` (además administra las keys del
comercio), `pos_client` (factura) y `read_only`.

**2. Registrar el CUIT y pedir el CSR**

```bash
curl -X POST localhost:3000/api/v1/fiscal-identities -H "x-api-key: <KEY>" \
  -H "Content-Type: application/json" \
  -d '{"cuit":"20111111112","businessName":"Mi Supermercado SRL","environment":"homologation","taxCondition":"RESPONSABLE_INSCRIPTO"}'
# → { "id": "<FI_ID>", "status": "PENDING_CERTIFICATE" }

curl -X POST localhost:3000/api/v1/fiscal-identities/<FI_ID>/certificate-requests -H "x-api-key: <KEY>"
# → { "csrPem": "-----BEGIN CERTIFICATE REQUEST-----..." }
```

La clave privada se genera en la API y nunca sale de ella.

**3. Tramitar el certificado en ARCA** (es la parte manual y la que más se traba)

- Homologación: con Clave Fiscal, servicio **WSASS**. "Crear Computador Fiscal" con un
  alias, pegar el `csrPem` y descargar el `.crt`. Después, en "Autorización a Servicios",
  autorizar el alias en `wsfe` y en `ws_sr_constancia_inscripcion`.
- Producción (Clave Fiscal nivel 3): en **Administración de Certificados Digitales**,
  agregar un alias, subir el CSR y descargar el `.crt`. En **Administrador de Relaciones
  de Clave Fiscal**, crear una relación para `wsfe` y otra para
  `ws_sr_constancia_inscripcion` con ese alias. Y en **Administración de Puntos de Venta
  y Domicilios**, dar de alta un punto de venta tipo "Factura Electrónica - WS": los de
  factura en línea o controlador fiscal no sirven para el web service.

**4. Subir el certificado y probar la conexión**

```bash
curl -X POST localhost:3000/api/v1/fiscal-identities/<FI_ID>/certificates -H "x-api-key: <KEY>" \
  -H "Content-Type: application/json" -d '{"certificatePem":"-----BEGIN CERTIFICATE-----\n..."}'

curl -X POST localhost:3000/api/v1/fiscal-identities/<FI_ID>/connection-tests -H "x-api-key: <KEY>"
# → { "status": "CONNECTED", "puntosVenta": [{ "nro": 1, "emisionTipo": "CAE", "bloqueado": false }] }
```

La API rechaza un certificado que no corresponde a la clave que generó. La prueba de
conexión además sincroniza los puntos de venta.

**5. Facturar**

```bash
curl -X POST localhost:3000/api/v1/invoices -H "x-api-key: <KEY>" \
  -H "x-idempotency-key: venta-1001" -H "Content-Type: application/json" -d '{
    "fiscalIdentityId": "<FI_ID>", "pointOfSaleNumber": 1, "voucherType": 6, "concept": 1,
    "pricesIncludeVat": true,
    "customer": { "docType": 99, "docNumber": "0", "name": "Consumidor Final", "taxCondition": 5 },
    "items": [{ "description": "Café 500g", "quantity": 2, "unitPrice": 4500, "vatRate": 21 }]
  }'
# → { "status": "AUTHORIZED", "voucherNumber": 104, "cae": "74421234567890", "totalAmount": "9000.00", ... }
```

Mandá siempre `x-idempotency-key`, uno por venta: si se corta la conexión y el POS
reintenta, recibe la misma factura en lugar de una nueva. Si ARCA no respondió, el
comprobante queda en `PENDING_RECONCILIATION`: se reintenta con la misma clave, o
`POST /api/v1/invoices/:id/reconcile` lo busca con `FECompConsultar` y recupera el CAE.
La API también concilia pendientes sola, en segundo plano.

Una nota de crédito o débito lleva el comprobante original:

```json
"voucherType": 8,
"associatedVouchers": [{ "voucherType": 6, "pointOfSale": 1, "voucherNumber": 104 }]
```

Tipos de comprobante: A `1`/`2`/`3`, B `6`/`7`/`8`, C `11`/`12`/`13`, M `51`/`52`/`53`
(factura, nota de débito y nota de crédito, en ese orden).

## Otros endpoints

```bash
GET /api/v1/documents/<INVOICE_ID>/pdf                 # PDF A4 (RG 1415 y 5003)
GET /api/v1/documents/<INVOICE_ID>/thermal?width=80    # ticket ESC/POS, 80 o 58 mm
GET /api/v1/documents/<INVOICE_ID>/qr?format=png       # QR de RG 5003, png o svg
GET /api/v1/taxpayers/30503612891                      # Padrón A5, con caché de 5.000 CUITs
DELETE /api/v1/fiscal-identities/<FI_ID>               # 409 si ya emitió comprobantes
```

También hay borradores (calculan impuestos sin pedir número a ARCA), Libro IVA Ventas en
CSV, resumen diario y registro de auditoría. La lista completa está en Swagger.

## Detalles que no se ven en el código a primera vista

- Las fechas fiscales se calculan en `America/Argentina/Buenos_Aires`, no en la hora del
  servidor. Una venta a las 23:59 cae en el día correcto aunque el contenedor esté en UTC.
- Dos cajas que emiten a la vez en el mismo punto de venta esperan su turno mediante un
  advisory lock de PostgreSQL. Por eso la numeración no salta ni se repite.
- El ticket de WSAA dura ~12 h. Se guarda en la base y se renueva en segundo plano apenas
  vence, así que una factura no espera ese login.

## Tests

```bash
npm test                 # unitarios + integración (mocks SOAP, PostgreSQL real)
npm run test:coverage
```

## Licencia

MIT, © 2026 Ian Diduch - Onion Sistemas. Ver [LICENSE](LICENSE).
