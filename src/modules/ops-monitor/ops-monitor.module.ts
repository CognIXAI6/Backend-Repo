import { Module } from '@nestjs/common';
import { OpsMonitorService } from './ops-monitor.service';

/** Registered in the REST API process only (AppModule), not the voice gateway. */
@Module({
  providers: [OpsMonitorService],
})
export class OpsMonitorModule {}
