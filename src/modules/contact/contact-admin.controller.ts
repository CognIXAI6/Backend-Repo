import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Knex } from 'knex';
import { KNEX_CONNECTION } from '@/database/database.module';
import { AdminGuard } from '../admin/admin.guard';
import { ContactDeliveryService } from './contact-delivery.service';

const STATUSES = ['pending', 'sending', 'delivered', 'failed'] as const;

const LIST_COLUMNS = [
  'id',
  'first_name',
  'last_name',
  'email',
  'contacting_as',
  'channel',
  'delivery_status',
  'delivery_attempts',
  'last_error_code',
  'delivered_at',
  'resolved_at',
  'created_at',
];

function toView(row: Record<string, any>) {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    contactingAs: row.contacting_as,
    channel: row.channel,
    ...(row.message !== undefined ? { message: row.message } : {}),
    createdAt: row.created_at,
    delivery: {
      status: row.delivery_status,
      attempts: row.delivery_attempts,
      lastErrorCode: row.last_error_code,
      ...(row.next_attempt_at !== undefined ? { nextAttemptAt: row.delivery_status === 'pending' ? row.next_attempt_at : null } : {}),
      ...(row.provider_message_id !== undefined ? { providerMessageId: row.provider_message_id } : {}),
      deliveredAt: row.delivered_at,
    },
    resolution: row.resolved_at
      ? { resolvedAt: row.resolved_at, ...(row.resolved_by !== undefined ? { resolvedBy: row.resolved_by, note: row.resolution_note } : {}) }
      : null,
  };
}

/**
 * Support readback for contact messages, admin portal only (AdminGuard).
 * Look a message up by its receipt id, see its delivery state, retry an
 * exhausted delivery, and mark a message resolved.
 */
@Controller('admin/contact-messages')
@UseGuards(AdminGuard)
export class ContactAdminController {
  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly delivery: ContactDeliveryService,
  ) {}

  @Get()
  async list(
    @Query('deliveryStatus') deliveryStatus?: string,
    @Query('unresolved') unresolved?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    if (deliveryStatus && !(STATUSES as readonly string[]).includes(deliveryStatus)) {
      throw new BadRequestException(`deliveryStatus must be one of ${STATUSES.join(', ')}`);
    }
    const take = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const pageNo = Math.max(1, Number.parseInt(page, 10) || 1);
    const base = this.knex('contact_messages')
      .modify((q) => {
        if (deliveryStatus) q.where('delivery_status', deliveryStatus);
        if (unresolved === 'true') q.whereNull('resolved_at');
      });
    const [rows, [{ count }]] = await Promise.all([
      base.clone().select(LIST_COLUMNS).orderBy('created_at', 'desc').limit(take).offset((pageNo - 1) * take),
      base.clone().count<{ count: string }[]>({ count: '*' }),
    ]);
    return { items: rows.map(toView), page: pageNo, limit: take, total: Number(count) };
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const row = await this.knex('contact_messages').where('id', id).first();
    if (!row) throw new NotFoundException('Contact message not found');
    return toView(row);
  }

  /** Puts a failed (or stuck pending) delivery back in the queue with a fresh set of attempts. */
  @Post(':id/retry-delivery')
  async retry(@Param('id') id: string) {
    const updated = await this.knex('contact_messages')
      .where('id', id)
      .whereIn('delivery_status', ['failed', 'pending'])
      .update({
        delivery_status: 'pending',
        delivery_attempts: 0,
        next_attempt_at: new Date(),
        lease_expires_at: null,
        updated_at: new Date(),
      })
      .returning('id');
    if (!updated.length) {
      const exists = await this.knex('contact_messages').where('id', id).first('delivery_status');
      if (!exists) throw new NotFoundException('Contact message not found');
      throw new BadRequestException(`Delivery is ${exists.delivery_status}; only failed or pending deliveries can be retried`);
    }
    this.delivery.kick();
    return this.get(id);
  }

  /** Marks a message handled by support (for example answered by hand after a failed delivery). */
  @Post(':id/resolve')
  async resolve(@Param('id') id: string, @Body() body: { note?: string }, @Req() req: { admin?: { id: string } }) {
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 2000) : null;
    const updated = await this.knex('contact_messages')
      .where('id', id)
      .update({ resolved_at: new Date(), resolved_by: req.admin?.id ?? null, resolution_note: note || null, updated_at: new Date() })
      .returning('id');
    if (!updated.length) throw new NotFoundException('Contact message not found');
    return this.get(id);
  }
}
