import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { VoiceController } from './controllers/voice.controller';
import { VideoAnalysisController } from './controllers/video-analysis.controller';
import { DeepgramService } from './services/deepgram.service';
import { ClaudeService } from './services/claude.service';
import { ConversationService } from './services/conversation.service';
import { RecordingTimingService } from './services/recording-timing.service';
import { ConversationCleanupService } from './services/conversation-cleanup.service';
import { GuestSessionService } from './services/guest-session.service';
import { VoiceVerificationService } from './services/voice-verification.service';
import { VideoAnalysisService } from './services/video-analysis.service';
import { voiceConfig } from '@/config/voice.config';
import { VoiceService } from './services/voice.service';
import { UsersModule } from '@/modules/users/users.module';
import { FieldsModule } from '@/modules/fields/fields.module';
import { EmailModule } from '@/modules/email/email.module';
import { SpeakersModule } from '@/modules/speakers/speakers.module';
import { DocumentModule } from '@/modules/documents/document.module';
import { ResourcesModule } from '@/modules/resources/resources.module';
import { PushNotificationModule } from '@/modules/notifications/push-notification.module';

@Module({
  imports: [
    ConfigModule.forFeature(voiceConfig),
    UsersModule,
    FieldsModule,
    EmailModule,
    SpeakersModule,
    DocumentModule,
    ResourcesModule,
    PushNotificationModule,
    JwtModule.registerAsync({
      useFactory: (configService: ConfigService) => ({
        secret: configService.get('jwt.secret'),
        signOptions: { expiresIn: configService.get('jwt.expiresIn') },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [VoiceController, VideoAnalysisController],
  providers: [
    // VoiceGateway deliberately lives in VoiceGatewayModule (see
    // voice-gateway.module.ts), not here — it's bootstrapped as its own
    // process (main-gateway.ts), separate from the REST API (main.ts), so
    // a burst of concurrent voice sessions can no longer starve the event
    // loop simple REST reads (GET /fields etc.) run on. This module stays
    // the home for the voice *domain's* REST controllers and the services
    // shared by both processes.
    VoiceService,
    DeepgramService,
    ClaudeService,
    ConversationService,
    RecordingTimingService,
    ConversationCleanupService,
    GuestSessionService,
    VoiceVerificationService,
    VideoAnalysisService,
  ],
  // GuestSessionService and VoiceVerificationService are exported
  // specifically so VoiceGatewayModule (a separate process) can inject
  // them for VoiceGateway — they weren't previously exported because
  // VoiceGateway used to resolve them as same-module providers.
  exports: [ConversationService, RecordingTimingService, ClaudeService, DeepgramService, VoiceService, GuestSessionService, VoiceVerificationService],
})
export class VoiceModule {}
