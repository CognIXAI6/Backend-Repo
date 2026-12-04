import { Controller, Post, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UploadFolder, UploadService } from "./upload.service";
import { CurrentUser, JwtAuthGuard } from "@/common";


// Signed-in users only: without the guard anyone could host files on our
// Cloudinary account (and userId below was always undefined).
@Controller('uploads')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(private readonly uploadService: UploadService) {}

@Post('upload')
  @UseInterceptors(FileInterceptor('file'))
  async uploadResource(
    @CurrentUser('id') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const result = await this.uploadService.uploadFile(file, UploadFolder.FILES, 'auto');

    return {
      message: 'File uploaded successfully',
      uploadedBy: userId,
      data: {
        publicId: result.public_id,
        url: result.secure_url,
        resourceType: result.resource_type,
        format: result.format,
        bytes: result.bytes,
        originalFilename: result.original_filename,
      },
    };
  }
}