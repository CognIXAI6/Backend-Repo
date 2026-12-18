import { ArgumentsHost, Catch, Controller, ExceptionFilter, HttpCode, Logger, Post, Req, Res, UseFilters } from '@nestjs/common';
import type { Request, Response } from 'express';
import * as Sentry from '@sentry/nestjs';
import { describeError } from '@/common/utils/log-safe.util';
import { ContactHttpError, sendContactError } from './contact.http';
import { ContactService } from './contact.service';
import { ContactDeliveryService } from './contact-delivery.service';

/**
 * Answers every failure on the public contact route in the contract's
 * { code, fieldErrors? } shape instead of the app-wide error envelope.
 * Anything unexpected becomes 503 CONTACT_UNAVAILABLE, with no diagnostics.
 */
@Catch()
export class ContactExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ContactExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof ContactHttpError) return sendContactError(res, exception);
    this.logger.error(`Contact intake failed unexpectedly: ${describeError(exception)}`);
    Sentry.withScope((scope) => {
      scope.setTag('source', 'contact_intake');
      Sentry.captureException(exception);
    });
    sendContactError(res, new ContactHttpError(503, 'CONTACT_UNAVAILABLE'));
  }
}

/**
 * Public Contact Us intake for the web and mobile forms. Anonymous: no auth
 * guard, and session cookies or tokens are ignored. CORS, content type, size
 * and JSON parsing are handled before this by the contact intake middleware
 * (see main.ts).
 */
@Controller('contact')
@UseFilters(ContactExceptionFilter)
export class ContactController {
  constructor(
    private readonly contactService: ContactService,
    private readonly delivery: ContactDeliveryService,
  ) {}

  @Post('messages')
  @HttpCode(202)
  async create(@Req() req: Request, @Res() res: Response): Promise<void> {
    const { receipt, created } = await this.contactService.submit(req);
    if (created) this.delivery.kick();
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json(receipt);
  }
}
