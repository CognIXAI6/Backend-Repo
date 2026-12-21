import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_INTERCEPTOR, APP_FILTER } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';

// Config
import {
  appConfig,
  databaseConfig,
  redisConfig,
  jwtConfig,
  emailConfig,
  cloudinaryConfig,
  stripeConfig,
  clerkConfig,
  flutterwaveConfig,
  geoConfig,
  notificationsConfig,
  cleanupConfig,
  chatConfig,
} from './config';

// Common
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { LoggerModule } from './common/logger/logger.module';

// Database
import { DatabaseModule } from './database/database.module';

// Modules
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { EmailModule } from './modules/email/email.module';
import { UploadModule } from './modules/upload/upload.module';
import { PaymentModule } from './modules/payment/payment.module';
import { FieldsModule } from './modules/fields/fields.module';
import { VerificationModule } from './modules/verification/verification.module';
import { SpeakersModule } from './modules/speakers/speakers.module';
import { VoiceModule } from './modules/voice/voice.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { HealthModule } from './modules/health/health.module';
import { SettingsModule } from './modules/settings/settings.module';
import { ResourcesModule } from './modules/resources/resources.module';
import { ConversationsModule } from './modules/conversations/conversations.module';
import { ChatModule } from './modules/chat/chat.module';
import { ErrorLogModule } from './modules/error-log/error-log.module';
import { AdminModule } from './modules/admin/admin.module';
import { DocumentModule } from './modules/documents/document.module';
import { PushNotificationModule } from './modules/notifications/push-notification.module';
import { EntitlementsModule } from './modules/entitlements/entitlements.module';
import { OpsMonitorModule } from './modules/ops-monitor/ops-monitor.module';
import { AccountExportModule } from './modules/account-export/account-export.module';
import { ContactModule } from './modules/contact/contact.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        databaseConfig,
        redisConfig,
        jwtConfig,
        emailConfig,
        cloudinaryConfig,
        stripeConfig,
        clerkConfig,
        flutterwaveConfig,
        geoConfig,
        notificationsConfig,
        cleanupConfig,
        chatConfig,
      ],
    }),
    ScheduleModule.forRoot(),
    LoggerModule,
    DatabaseModule,
    EntitlementsModule,
    EmailModule,
    UploadModule,
    AuthModule,
    UsersModule,
    PaymentModule,
    FieldsModule,
    VerificationModule,
    SpeakersModule,
    VoiceModule,
    OnboardingModule,
    HealthModule,
    SettingsModule,
    ResourcesModule,
    ConversationsModule,
    ChatModule,
    ErrorLogModule,
    AdminModule,
    DocumentModule,
    PushNotificationModule,
    OpsMonitorModule,
    ContactModule,
    AccountExportModule,
  ],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: ResponseInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}