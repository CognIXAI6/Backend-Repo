import { Module } from '@nestjs/common';
import { ResourcesController } from './resources.controller';
import { ResourcesService } from './resources.service';
import { DocumentExtractionService } from './document-extraction.service';
import { WebCrawlService } from './web-crawl.service';
import { ResourceContentService } from './resource-content.service';

@Module({
  controllers: [ResourcesController],
  providers: [ResourcesService, DocumentExtractionService, WebCrawlService, ResourceContentService],
  exports: [ResourcesService, DocumentExtractionService, WebCrawlService, ResourceContentService],
})
export class ResourcesModule {}