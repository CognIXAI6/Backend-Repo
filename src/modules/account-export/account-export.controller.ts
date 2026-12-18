import {
  ArgumentsHost,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpException,
  Logger,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import * as Sentry from '@sentry/nestjs';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { describeError } from '@/common/utils/log-safe.util';
import { ExportHttpError, sendExportError } from './account-export.http';
import { AccountExportService } from './account-export.service';
import { AccountExportWorker } from './account-export.worker';

export const EXPORT_FILENAME = 'cognix-account-data.zip';

/**
 * Answers every failure on the export routes, the auth guard's included, in
 * the contract's { code } shape instead of the app-wide error envelope.
 */
@Catch()
export class AccountExportExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('AccountExportExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof ExportHttpError) return sendExportError(res, exception);
    if (exception instanceof UnauthorizedException) return sendExportError(res, new ExportHttpError(401, 'UNAUTHENTICATED'));
    if (exception instanceof HttpException && exception.getStatus() < 500) {
      return sendExportError(res, new ExportHttpError(400, 'INVALID_EXPORT_REQUEST'));
    }
    this.logger.error(`Account export request failed unexpectedly: ${describeError(exception)}`);
    Sentry.withScope((scope) => {
      scope.setTag('source', 'account_export');
      Sentry.captureException(exception);
    });
    sendExportError(res, new ExportHttpError(503, 'EXPORT_UNAVAILABLE'));
  }
}

/**
 * Account data exports for the signed-in user (web Settings, mobile Privacy &
 * Data). The account always comes from the access token; no route or body
 * field names an account. CORS, no-store and body reading are handled ahead
 * of this by the export HTTP middleware (see http-app.setup.ts).
 */
@Controller('account/data-exports')
@UseFilters(AccountExportExceptionFilter)
@UseGuards(JwtAuthGuard)
export class AccountExportController {
  constructor(
    private readonly exports: AccountExportService,
    private readonly worker: AccountExportWorker,
  ) {}

  @Post()
  async create(@CurrentUser('id') userId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const { view, created } = await this.exports.request(userId, req);
    if (created) this.worker.kick();
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json(view);
  }

  @Get(':id')
  async status(@CurrentUser('id') userId: string, @Param('id') id: string, @Res() res: Response): Promise<void> {
    const view = await this.exports.get(userId, id);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(view);
  }

  @Get(':id/download')
  async download(@CurrentUser('id') userId: string, @Param('id') id: string, @Res() res: Response): Promise<void> {
    const zip = await this.exports.archive(userId, id);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${EXPORT_FILENAME}"`);
    res.setHeader('Content-Length', String(zip.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).end(zip);
  }
}
