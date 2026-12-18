// ⚠️  Must be the very first import — Sentry patches Node.js modules at load time.
import './instrument';

import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { configureHttpApp } from './http-app.setup';

// NestJS's own exception filters do not cover Node.js-level EventEmitter
// errors. The Deepgram SDK's WS-close race that used to land here is now
// absorbed at its source in DeepgramService (see the permanent no-op error
// listener in createLiveSession), so this handler stays a plain fail-fast:
// log to Sentry, then re-throw so PM2 restarts the process. Per Node's own
// docs, it is not safe to resume normal operation after uncaughtException.
import * as Sentry from '@sentry/nestjs';

process.on('uncaughtException', (err: Error) => {
  Sentry.captureException(err, { tags: { source: 'uncaughtException' } });
  console.error('[uncaughtException] Re-throwing fatal error:', err);
  throw err;
});

process.on('unhandledRejection', (reason: unknown) => {
  Sentry.captureException(reason, { tags: { source: 'unhandledRejection' } });
  console.error('[unhandledRejection]', reason);
});

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
  });

  // Use Pino logger
  app.useLogger(app.get(Logger));

  configureHttpApp(app);
  const configService = app.get(ConfigService);
  const port = configService.get('app.port');
  const apiPrefix = configService.get('app.apiPrefix');
  const apiVersion = configService.get('app.apiVersion');

  await app.listen(port);

  // A stuck REST request (e.g. waiting on a starved DB-pool connection)
  // previously had no cap — it just held the connection open until the
  // client's own 15s axios timeout gave up client-side, with nothing
  // server-side ever failing fast, logging, or freeing the connection.
  // This forces a definite end: Node emits 'timeout' on the socket, Express
  // writes a real 503 the client's retry logic can react to immediately,
  // and the connection/pool slot gets freed instead of sitting open.
  // Node's socket timeout only governs the HTTP request/response cycle —
  // once Socket.IO upgrades a connection to a WebSocket, that socket is no
  // longer driven through this path, so the voice gateway is unaffected.
  const httpServer = app.getHttpServer();
  httpServer.setTimeout(30_000, (socket: import('net').Socket) => {
    if (!socket.destroyed) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    }
  });

  const logger = app.get(Logger);
  logger.log(`🚀 CognIX AI API running on: http://localhost:${port}`);
  logger.log(`📚 API Version: ${apiVersion}`);
  logger.log(`🔗 Base URL: http://localhost:${port}/${apiPrefix}/${apiVersion}`);
}

bootstrap();
