import { Controller, Get, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { AccountExportService, ExportView } from './account-export.service';
import { AccountExportWorker } from './account-export.worker';

export const EXPORT_FILENAME = 'cognix-account-data.zip';

/**
 * Account data exports for the signed-in user (web Settings, mobile Privacy &
 * Data). The account always comes from the access token; no route or body
 * field names an account. JSON responses use the app-wide envelope
 * ({ status, data }); errors use the global exception filter's shape.
 */
@Controller('account/data-exports')
@UseGuards(JwtAuthGuard)
export class AccountExportController {
  constructor(
    private readonly exports: AccountExportService,
    private readonly worker: AccountExportWorker,
  ) {}

  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async create(@CurrentUser('id') userId: string, @Req() req: Request): Promise<ExportView> {
    const { view, created } = await this.exports.request(userId, req);
    if (created) this.worker.kick();
    return view;
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async status(@CurrentUser('id') userId: string, @Param('id') id: string): Promise<ExportView> {
    return this.exports.get(userId, id);
  }

  /** The ZIP itself, so it bypasses the JSON envelope. Errors are thrown before anything is written. */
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
