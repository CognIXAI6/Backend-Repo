import { Module, Global } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ErrorLogService } from './error-log.service';
import { ErrorLogController } from './error-log.controller';
import { AdminGuard } from '@/modules/admin/admin.guard';

@Global()
@Module({
  // JwtModule backs AdminGuard on the controller (it passes the secret explicitly).
  imports: [JwtModule.register({})],
  controllers: [ErrorLogController],
  providers: [ErrorLogService, AdminGuard],
  exports: [ErrorLogService],
})
export class ErrorLogModule {}
