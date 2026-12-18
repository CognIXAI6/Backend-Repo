import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AdminGuard } from '../admin/admin.guard';
import { ContactController } from './contact.controller';
import { ContactAdminController } from './contact-admin.controller';
import { ContactService } from './contact.service';
import { ContactDeliveryService } from './contact-delivery.service';
import { ContactRateLimiter } from './contact-rate-limiter.service';

@Module({
  imports: [JwtModule.register({})],
  controllers: [ContactController, ContactAdminController],
  providers: [ContactService, ContactDeliveryService, ContactRateLimiter, AdminGuard],
})
export class ContactModule {}
