import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { errorHandler } from '../core/errors/error-handler.js';
import { healthRoutes } from './routes/health.js';
import { tenantRoutes } from '../modules/tenants/presentation/tenant-routes.js';
import { auditRoutes } from '../modules/audit/presentation/audit-routes.js';
import { customerRoutes } from '../modules/customers/presentation/customer-routes.js';
import { productRoutes } from '../modules/products/presentation/product-routes.js';
import { fiscalIdentityRoutes } from '../modules/fiscal-identities/presentation/fiscal-identity-routes.js';
import { invoiceRoutes } from '../modules/invoices/presentation/invoice-routes.js';
import { documentRoutes } from '../modules/documents/presentation/document-routes.js';
import { reportRoutes } from '../modules/reports/presentation/report-routes.js';
import { taxpayerRoutes } from '../modules/taxpayers/presentation/taxpayer-routes.js';
import { logger } from './logger.js';
import { rateLimitKey } from '../core/security/rate-limit-key.js';
import { getContextOfRequest, openRequestContext, resumeRequestContext } from '../core/request-context.js';
import { serverTimingHeader, timingsForLog } from '../core/request-timing.js';
import { getContainer, type ServiceContainer } from './container.js';

/**
 * Convierte un patrón de origen CORS (incluyendo wildcards como *.midominio.com o https://*.midominio.com)
 * en un string exacto o un RegExp compatible con Fastify CORS.
 */
export function parseCorsOrigin(pattern: string): string | RegExp {
  const trimmed = pattern.trim();
  if (trimmed === '*') return '*';

  if (trimmed.includes('*')) {
    let raw = trimmed;
    let proto = 'https?:\\/\\/';
    if (/^https?:\/\//i.test(raw)) {
      const match = raw.match(/^(https?:\/\/)(.*)$/i);
      if (match && match[1] && match[2]) {
        proto = match[1].replace(/\//g, '\\/');
        raw = match[2];
      }
    }
    const cleanDomain = raw.replace(/^\*\.?/, '');
    const escapedDomain = cleanDomain.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${proto}(?:[a-zA-Z0-9-]+\\.)*${escapedDomain}(?::\\d+)?$`, 'i');
  }

  return trimmed;
}

/**
 * Opciones de @fastify/cors a partir de CORS_ORIGIN:
 * - "none": la API no emite cabeceras CORS, así que ningún navegador puede leer sus respuestas desde otro sitio.
 *   Es lo indicado cuando sólo la llaman servidores (backend del POS, integraciones) y nunca un navegador.
 * - "*": cualquier origen, sin credenciales.
 * - lista separada por coma de orígenes exactos o con comodín de subdominio (https://*.midominio.com).
 */
export function corsOptions(corsOrigin: string) {
  const value = corsOrigin.trim();
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  if (value.toLowerCase() === 'none') return { origin: false, methods };
  // La API se autentica por cabecera (x-api-key / Bearer), no por cookies: nunca se habilitan credenciales
  // con un origen comodín, que permitiría a cualquier sitio leer respuestas con la sesión del navegador.
  if (value === '*') return { origin: '*', credentials: false, methods };
  return { origin: value.split(',').filter((o) => o.trim()).map(parseCorsOrigin), credentials: true, methods };
}

/**
 * TRUST_PROXY: "false" (default), "true", un número de saltos (p. ej. "1") o una lista de IPs/CIDR separadas por coma.
 */
export function parseTrustProxy(value: string): boolean | number | string {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'false') return false;
  if (trimmed === 'true') return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export interface CreateAppOptions {
  container?: ServiceContainer;
  enableLogging?: boolean;
  rateLimitMax?: number;
}

export async function createApp(options?: CreateAppOptions): Promise<FastifyInstance> {
  const container = options?.container || getContainer();
  const config = container.config;

  const fastifyOptions: FastifyServerOptions = {
    // Detrás de un proxy inverso (Traefik/Dokploy) request.ip debe ser la IP real del cliente
    // Fastify admite un número de saltos aunque sus tipos no lo declaren
    trustProxy: parseTrustProxy(config.TRUST_PROXY) as NonNullable<FastifyServerOptions['trustProxy']>
  };

  if (options?.enableLogging !== false) {
    fastifyOptions.loggerInstance = logger;
  }

  const app = Fastify(fastifyOptions).withTypeProvider<TypeBoxTypeProvider>();

  // Manejo global de errores
  app.setErrorHandler((error, request, reply) => {
    return errorHandler(error as Error, request, reply);
  });

  // Contexto del pedido para la auditoría (IP y API Key). Hooks con callback: `als.run` envuelve
  // el resto del ciclo; un hook async no propagaría el contexto. Se retoma en preValidation porque
  // el parseo del body lo pierde. Van antes que cualquier otro hook de esas fases.
  app.addHook('onRequest', (request, _reply, done) => {
    openRequestContext(request, { ip: request.ip }, done);
  });
  app.addHook('preValidation', (request, _reply, done) => {
    resumeRequestContext(request, done);
  });

  // Tiempos por etapa (WSAA, WSFE, base, locks) de los pedidos que los registran: header Server-Timing para quien
  // llama (el POS los suma a su propia medición) y una línea `timing` en el log
  app.addHook('onSend', async (request, reply, payload) => {
    const timings = getContextOfRequest(request)?.timings;
    if (timings && timings.length > 0) {
      reply.header('Server-Timing', `${serverTimingHeader(timings)}, total;dur=${Math.round(reply.elapsedTime)}`);
    }
    return payload;
  });
  app.addHook('onResponse', async (request, reply) => {
    const timings = getContextOfRequest(request)?.timings;
    if (timings && timings.length > 0) {
      request.log.info(
        {
          method: request.method,
          url: request.routeOptions.url,
          statusCode: reply.statusCode,
          totalMs: Math.round(reply.elapsedTime),
          timings: timingsForLog(timings)
        },
        'timing'
      );
    }
  });

  // M7: Rechazar bytes nulos (\u0000 / %00) en URL, queries y body que Postgres rechaza con 22021
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.includes('%00') || request.url.includes('\u0000')) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'BAD_REQUEST',
        code: 'INVALID_INPUT',
        message: 'La URL o parámetros de la petición contienen caracteres nulos no permitidos.'
      });
    }
  });

  app.addHook('preValidation', async (request, reply) => {
    if (request.body && typeof request.body === 'object') {
      try {
        const bodyStr = JSON.stringify(request.body);
        if (bodyStr.includes('\\u0000') || bodyStr.includes('\u0000')) {
          return reply.status(400).send({
            statusCode: 400,
            error: 'BAD_REQUEST',
            code: 'INVALID_INPUT',
            message: 'El cuerpo de la petición contiene caracteres nulos no permitidos.'
          });
        }
      } catch {
        // noop
      }
    }
  });

  // Seguridad y cabeceras
  await app.register(helmet, {
    contentSecurityPolicy: config.NODE_ENV === 'production'
  });
  await app.register(cors, corsOptions(config.CORS_ORIGIN));

  // Limitador de peticiones por inquilino / IP
  await app.register(rateLimit, {
    max: options?.rateLimitMax ?? (config.NODE_ENV === 'test' ? 10000 : config.RATE_LIMIT_MAX),
    timeWindow: config.RATE_LIMIT_WINDOW_MS,
    // Bucket por API Key sólo para claves ya autenticadas; el resto (incluidas claves falsas) se limita por IP
    keyGenerator: (request) => rateLimitKey(request.headers, request.ip),
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Too Many Requests',
      message: `Has superado el límite de ${context.max} peticiones por ventana de tiempo. Por favor, reintenta en ${Math.ceil(context.ttl / 1000)} segundos.`
    })
  });

  // Documentación OpenAPI / Swagger
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'API de Facturación Electrónica ARCA (ex-AFIP)',
        description:
          'API REST multi-tenant para emisión de comprobantes fiscales, autenticación WSAA, WSFEv1 y gestión de identidades fiscales.',
        version: '0.1.0'
      },
      servers: [
        {
          url: `http://${config.HOST === '0.0.0.0' ? 'localhost' : config.HOST}:${config.PORT}`,
          description: 'Servidor Local / VPS'
        }
      ],
      components: {
        securitySchemes: {
          apiKeyAuth: {
            type: 'apiKey',
            name: 'x-api-key',
            in: 'header',
            description: 'API Key del comercio o clave maestra de administración'
          }
        }
      },
      tags: [
        { name: 'Health', description: 'Monitoreo de estado y dependencias' },
        { name: 'Tenants', description: 'Gestión de comercios y API Keys multi-tenant' },
        { name: 'Audit', description: 'Pistas y registros de auditoría' },
        { name: 'Invoices', description: 'Emisión y consulta de facturas y notas' },
        { name: 'Fiscal Identities', description: 'Vinculación de comercios con ARCA' },
        { name: 'Taxpayer Registry', description: 'Consulta al padrón oficial de ARCA' },
        { name: 'Catalogs', description: 'Tablas de parámetros fiscales' }
      ]
    }
  });

  const docsEnabled = config.DOCS_ENABLED ? config.DOCS_ENABLED === 'true' : config.NODE_ENV !== 'production';
  if (docsEnabled) {
    await app.register(swaggerUi, {
      routePrefix: '/documentation',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true
      }
    });
  }

  // Rutas base
  await app.register(healthRoutes);

  // Rutas de Multi-tenancy y Auditoría
  await app.register(tenantRoutes);
  await app.register(auditRoutes);

  // Rutas de Catálogos Comerciales (Clientes y Productos)
  await app.register(customerRoutes);
  await app.register(productRoutes);

  // Rutas de Integración ARCA e Identidades Fiscales
  await app.register(fiscalIdentityRoutes);

  // Rutas de Facturación Electrónica (Fase 5)
  await app.register(invoiceRoutes);

  // Rutas de Documentos, Impresión Térmica, QR y Notificaciones (Fase 6)
  await app.register(documentRoutes);

  // Rutas de Reportes Fiscales y Padrón de Contribuyentes (Fase 7)
  await app.register(reportRoutes);
  await app.register(taxpayerRoutes);

  // Ruta raíz informativa segura (L8: no expone rutas internas ni entorno sin autenticación)
  app.get('/', async (_req, reply) => {
    return reply.send({
      name: 'ARCA Fiscal API',
      status: 'ok',
      version: '0.1.0'
    });
  });

  return app as unknown as FastifyInstance;
}
