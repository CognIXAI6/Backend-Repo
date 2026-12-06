import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  DefaultValuePipe,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ResourcesService } from './resources.service';
import { ResourceContentService } from './resource-content.service';
import { JwtAuthGuard, CurrentUser } from '@/common';
import { CreateResourceDto, UpdateResourceDto, ResourceQueryDto } from './dto/resources.dto';

/** 50 MB in bytes — enforced at the Multer layer before the file hits memory. */
const MAX_FILE_SIZE = 50 * 1024 * 1024;

@Controller('resources')
@UseGuards(JwtAuthGuard)
export class ResourcesController {
  constructor(
    private resourcesService: ResourcesService,
    private resourceContent: ResourceContentService,
  ) {}

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_SIZE } }))
  async create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateResourceDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.resourcesService.create(userId, dto, file);
  }

  @Get()
  async findAll(
    @CurrentUser('id') userId: string,
    @Query() query: ResourceQueryDto,
  ) {
    return this.resourcesService.findAll(userId, query);
  }

  @Get('stats')
  async getStats(@CurrentUser('id') userId: string) {
    return this.resourcesService.getResourceStats(userId);
  }

  @Get('field/:fieldId')
  async getByField(
    @CurrentUser('id') userId: string,
    @Param('fieldId') fieldId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.resourcesService.getResourcesByField(userId, fieldId, page, limit);
  }

  @Get('rag')
  async getForRag(
    @CurrentUser('id') userId: string,
    @Query('fieldId') fieldId?: string,
  ) {
    return this.resourcesService.getResourcesForRag(userId, fieldId);
  }

  @Get(':id')
  async findOne(
    @CurrentUser('id') userId: string,
    @Param('id') resourceId: string,
  ) {
    return this.resourcesService.findOne(userId, resourceId);
  }

  /**
   * In-app preview of a resource file, always served inline so the browser shows it
   * instead of downloading it. PDFs, images, audio and video come back as the file;
   * Word documents and other readable files come back as a self-contained HTML page.
   */
  @Get(':id/preview')
  async preview(
    @CurrentUser('id') userId: string,
    @Param('id') resourceId: string,
    @Res() res: Response,
  ) {
    const preview = await this.resourceContent.getPreview(userId, resourceId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    if (preview.kind === 'file') {
      res.setHeader('Content-Type', preview.contentType);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(preview.fileName)}`);
      res.send(preview.body);
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline');
    res.send(preview.html);
  }

  @Patch(':id')
  async update(
    @CurrentUser('id') userId: string,
    @Param('id') resourceId: string,
    @Body() dto: UpdateResourceDto,
  ) {
    return this.resourcesService.update(userId, resourceId, dto);
  }

  @Delete(':id')
  async delete(
    @CurrentUser('id') userId: string,
    @Param('id') resourceId: string,
  ) {
    return this.resourcesService.delete(userId, resourceId);
  }
}
