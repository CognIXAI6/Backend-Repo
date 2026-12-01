import {
  Controller,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard, CurrentUser } from '@/common';
import { VideoAnalysisService } from '../services/video-analysis.service';
import { EntitlementsService } from '@/modules/entitlements/entitlements.service';
import { UsageService } from '@/modules/entitlements/usage.service';

const VIDEO_SIZE_LIMIT = 200 * 1024 * 1024; // 200 MB

@Controller('voice')
@UseGuards(JwtAuthGuard)
export class VideoAnalysisController {
  constructor(
    private readonly videoAnalysisService: VideoAnalysisService,
    private readonly entitlementsService: EntitlementsService,
    private readonly usageService: UsageService,
  ) {}

  @Post('analyse-video')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: VIDEO_SIZE_LIMIT },
      fileFilter: (_req, file, cb) => {
        if (!file.mimetype.startsWith('video/')) {
          return cb(new BadRequestException('Only video files are accepted.'), false);
        }
        cb(null, true);
      },
    }),
  )
  async analyseVideo(
    @CurrentUser('id') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('No video file provided.');
    }

    // Checked before the (slow) ffmpeg/transcription work below, not after —
    // a blocked user gets an instant, clear answer instead of waiting out a
    // multi-minute analysis only to be told no at the very end.
    const { entitlements } = await this.entitlementsService.getUserEntitlements(userId);
    if (entitlements.maxVideoAnalysesPerMonth <= 0) {
      throw new ForbiddenException('Upgrade your account to use this feature.');
    }

    // Reserve the analysis atomically BEFORE the work. The old check-then-consume let
    // parallel uploads all pass the check and exceed the monthly cap.
    const reserved = await this.usageService.tryConsume(userId, 'video_analyses', 1, entitlements.maxVideoAnalysesPerMonth);
    if (!reserved.canUse) {
      throw new ForbiddenException(
        `You've used all ${reserved.limit} video analyses included in your plan this month. Upgrade for more.`,
      );
    }

    let result;
    try {
      result = await this.videoAnalysisService.analyseVideo(file, {
        maxDurationSeconds: entitlements.maxVideoMinutesPerAnalysis > 0 ? entitlements.maxVideoMinutesPerAnalysis * 60 : undefined,
      });
    } catch (err) {
      // A failed analysis (bad file, too long, no speech) does not use up the allowance.
      await this.usageService.release(userId, 'video_analyses', 1).catch(() => undefined);
      throw err;
    }

    return {
      data: result,
    };
  }
}
