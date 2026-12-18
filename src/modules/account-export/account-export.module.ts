import { Module } from '@nestjs/common';
import { AccountExportController } from './account-export.controller';
import { AccountExportService } from './account-export.service';
import { AccountExportWorker } from './account-export.worker';

@Module({
  controllers: [AccountExportController],
  providers: [AccountExportService, AccountExportWorker],
})
export class AccountExportModule {}
