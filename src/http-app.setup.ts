import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bodyParser from 'body-parser';
import { correlationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { buildAllowedOrigins } from './common/utils/cors-origins.util';
import { CONTACT_INTAKE_FLAG, createContactIntakeMiddleware } from './modules/contact/contact.http';
import { EXPORT_HTTP_FLAG, createExportHttpMiddleware } from './modules/account-export/account-export.http';

/**
 * The HTTP pipeline main.ts applies before listen: middleware order, CORS,
 * prefix, versioning and validation. Kept in one place so integration tests
 * run requests through exactly the same stack.
 */
export function configureHttpApp(app: INestApplication): void {
  // Stamp every request with a correlation ID before anything else runs, so
  // it's available to every downstream handler and to the exception filter.
  app.use(correlationIdMiddleware);

  const configService = app.get(ConfigService);
  const apiPrefix = configService.get('app.apiPrefix');
  const apiVersion = configService.get('app.apiVersion');
  const allowedOrigins = buildAllowedOrigins(configService.get<string>('app.frontendUrl'));

  // Public Contact Us endpoint: its own CORS, size limit, content-type and
  // JSON handling, ahead of the global parser below (which then skips it).
  app.use(
    createContactIntakeMiddleware({
      path: `/${apiPrefix}/${apiVersion}/contact/messages`,
      allowedOrigins,
    }),
  );

  // Account data exports: contract-exact CORS (including on errors), no-store,
  // and their own small JSON body handling, ahead of the global parser.
  app.use(
    createExportHttpMiddleware({
      basePath: `/${apiPrefix}/${apiVersion}/account/data-exports`,
      allowedOrigins,
    }),
  );

  // Single JSON body parser: 15 MB limit + rawBody capture for Stripe webhook
  // verification. Must be registered once — multiple body parsers on the same
  // route consume the stream and leave req.rawBody undefined.
  app.use(
    bodyParser.json({
      limit: '15mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(bodyParser.urlencoded({ limit: '15mb', extended: true }));

  // CORS (the contact and export endpoints answer their own CORS and are skipped here).
  app.enableCors((req: any, callback) => {
    if (req[CONTACT_INTAKE_FLAG] || req[EXPORT_HTTP_FLAG]) return callback(null, { origin: false });
    callback(null, {
      origin: allowedOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });
  });

  // Global prefix: /api
  app.setGlobalPrefix(apiPrefix);

  // API versioning: /api/v1
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: apiVersion.replace('v', ''),
  });

  // Validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

}
