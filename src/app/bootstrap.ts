import { createApp } from './server.js';
import { loadConfig } from './config.js';
import { logger } from './logger.js';
import { closeDatabaseConnection } from '../infrastructure/database/connection.js';
import { runMigrations } from '../infrastructure/database/migrate.js';
import { IdempotencyService } from '../core/security/idempotency-service.js';
import { InvoiceService } from '../modules/invoices/application/invoice-service.js';

async function bootstrap() {
  const config = loadConfig();

  try {
    // 1. Ejecutar migraciones automáticas al iniciar
    await runMigrations();

    const app = await createApp({ enableLogging: true });

    await app.listen({
      port: config.PORT,
      host: config.HOST
    });

    const address = `http://${config.HOST === '0.0.0.0' ? 'localhost' : config.HOST}:${config.PORT}`;
    logger.info(`🚀 Servidor ARCA API escuchando en: ${address}`);
    if (app.hasRoute({ method: 'GET', url: '/documentation' })) {
      logger.info(`📖 Documentación Swagger UI disponible en: ${address}/documentation`);
    }

    // Limpieza periódica de claves de idempotencia vencidas
    const purgeIdempotency = () =>
      IdempotencyService.purgeExpired()
        .then((count) => {
          if (count > 0) logger.info({ count }, 'Claves de idempotencia vencidas eliminadas');
        })
        .catch((err: unknown) => logger.warn({ err }, 'Error al purgar claves de idempotencia vencidas'));
    const purgeTimer = setInterval(() => void purgeIdempotency(), 60 * 60 * 1000);
    purgeTimer.unref();
    void purgeIdempotency();

    // M3: Conciliación periódica en segundo plano de comprobantes PENDING_RECONCILIATION
    const reconcilePending = () =>
      new InvoiceService()
        .reconcileAllPending()
        .then((res) => {
          if (res.reconciled > 0) logger.info(res, 'Comprobantes pendientes conciliados automáticamente en segundo plano');
        })
        .catch((err: unknown) => logger.warn({ err }, 'Error en proceso de conciliación periódica'));
    const reconcileTimer = setInterval(() => void reconcilePending(), 2 * 60 * 1000);
    reconcileTimer.unref();

    // Precarga del último número por secuencia: la primera factura después de un deploy no espera a ARCA
    const warmTimer = setTimeout(() => {
      const started = Date.now();
      void new InvoiceService()
        .warmSequenceCache()
        .then((res) => logger.info({ ...res, ms: Date.now() - started }, 'Secuencias fiscales precargadas'))
        .catch((err: unknown) => logger.warn({ err }, 'Error al precargar las secuencias fiscales'));
    }, 5_000);
    warmTimer.unref();

    // Ticket WSAA: se renueva apenas ARCA lo permite (al vencer), así ningún comprobante espera el login
    // Una pasada a la vez: con ARCA lento una puede durar más que el intervalo
    let wsaaRunning = false;
    const refreshWsaa = () => {
      if (wsaaRunning) return;
      wsaaRunning = true;
      new InvoiceService()
        .refreshExpiringWsaaTickets()
        .then((res) => {
          if (res.renewed > 0 || res.failed > 0) logger.info(res, 'Tickets WSAA renovados en segundo plano');
        })
        .catch((err: unknown) => logger.warn({ err }, 'Error al renovar los tickets WSAA en segundo plano'))
        .finally(() => {
          wsaaRunning = false;
        });
    };
    const wsaaTimer = setInterval(refreshWsaa, 60 * 1000);
    wsaaTimer.unref();

    // Manejo de apagado elegante (graceful shutdown)
    let shuttingDown = false;
    const gracefulShutdown = async (reason: string, exitCode: number) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`${reason}. Cerrando conexiones con gracia...`);
      clearInterval(purgeTimer);
      clearInterval(reconcileTimer);
      clearTimeout(warmTimer);
      clearInterval(wsaaTimer);

      // Si algo queda colgado (p. ej. una llamada a ARCA en curso), no bloquear el reinicio del contenedor
      const forceExit = setTimeout(() => {
        logger.error('El apagado excedió 10 s; se fuerza la salida');
        process.exit(exitCode || 1);
      }, 10000);
      forceExit.unref();

      try {
        await app.close();
        await closeDatabaseConnection();
        logger.info('Servidor y conexiones finalizados con éxito');
        process.exit(exitCode);
      } catch (err) {
        logger.error({ err }, 'Error durante el apagado del servidor');
        process.exit(1);
      }
    };

    process.on('SIGINT', () => void gracefulShutdown('Señal SIGINT recibida', 0));
    process.on('SIGTERM', () => void gracefulShutdown('Señal SIGTERM recibida', 0));

    // Un error no controlado deja el proceso en estado incierto: registrarlo y reiniciar de forma ordenada
    process.on('unhandledRejection', (reason) => {
      logger.fatal({ err: reason }, 'Promesa rechazada sin manejar');
      void gracefulShutdown('Promesa rechazada sin manejar', 1);
    });
    process.on('uncaughtException', (err) => {
      logger.fatal({ err }, 'Excepción no controlada');
      void gracefulShutdown('Excepción no controlada', 1);
    });
  } catch (err) {
    logger.fatal({ err }, 'Fallo crítico al iniciar el servidor ARCA API');
    await closeDatabaseConnection();
    process.exit(1);
  }
}

void bootstrap();
