import { Controller, Header, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ContactReceipt, ContactService } from './contact.service';
import { ContactDeliveryService } from './contact-delivery.service';

/**
 * Public Contact Us intake for the web and mobile forms. Anonymous: no auth
 * guard, and session cookies or tokens are ignored. CORS, content type, size
 * and JSON parsing are handled before this by the contact intake middleware
 * (see http-app.setup.ts). Responses use the app-wide envelope
 * ({ status, data } and the global exception filter's error shape).
 */
@Controller('contact')
export class ContactController {
  constructor(
    private readonly contactService: ContactService,
    private readonly delivery: ContactDeliveryService,
  ) {}

  @Post('messages')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async create(@Req() req: Request): Promise<ContactReceipt> {
    const { receipt, created } = await this.contactService.submit(req);
    if (created) this.delivery.kick();
    return receipt;
  }
}
