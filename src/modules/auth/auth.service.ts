import {
  Injectable,
  Inject,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomInt } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { createClerkClient, verifyToken as verifyClerkToken } from '@clerk/backend';
import { Knex } from 'knex';
import { KNEX_CONNECTION } from '@/database/database.module';
import { UsersService, User } from '@/modules/users/users.service';
import { EmailService } from '@/modules/email/email.service';
import { generateToken, addDays, isExpired, addMinutes } from '@/common';
import { ErrorLogService } from '@/modules/error-log/error-log.service';
import { SendOtpDto, VerifyOtpDto, ClerkSyncDto, RefreshTokenDto } from './dto/auth.dto';
import { describeError } from '@/common/utils/log-safe.util';

/** Wrong guesses allowed against one sign-in code before it is burned. */
export const OTP_MAX_FAILED_ATTEMPTS = 5;
/** Codes one email address may request inside OTP_SEND_WINDOW_MINUTES. */
export const OTP_MAX_SENDS_PER_WINDOW = 5;
export const OTP_SEND_WINDOW_MINUTES = 15;
/** Minimum gap between two codes to the same address. */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;

/** Six digits from the CSPRNG (Math.random is predictable). */
function generateSecureOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private clerkClient: ReturnType<typeof createClerkClient> | null = null;
  private clerkSecretKey: string | undefined;

  constructor(
    @Inject(KNEX_CONNECTION) private knex: Knex,
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private emailService: EmailService,
    private errorLogService: ErrorLogService,
  ) {
    this.clerkSecretKey = this.configService.get<string>('clerk.secretKey');
    if (this.clerkSecretKey) {
      this.clerkClient = createClerkClient({ secretKey: this.clerkSecretKey });
    }
  }

  /**
   * Step 1: Send a 6-digit OTP to the provided email.
   *
   * Works for both new users (registration) and existing users (passwordless login).
   * If the user already exists we simply send a fresh OTP — no separate "login vs register"
   * distinction needed on the client.
   */
  async sendOtp(dto: SendOtpDto) {
    const email = dto.email.toLowerCase();

    await this.assertCanSendOtp(email);

    // Invalidate any previous unused OTPs for this address
    await this.knex('registration_otps')
      .where('email', email)
      .andWhere('used', false)
      .update({ used: true });

    const otp = generateSecureOtp();
    const hashedOtp = await bcrypt.hash(otp, 10);

    await this.knex('registration_otps').insert({
      email,
      token: hashedOtp,
      niche_id: dto.niche_id ?? null,
      expires_at: addMinutes(new Date(), 10),
    });

    const existingUser = await this.usersService.findByEmail(email);

    // Send email in the background — do not await so the client gets an
    // immediate response. The OTP is already persisted in the DB.
    const emailPromise = existingUser
      ? this.emailService.sendLoginOtpEmail(email, otp, existingUser.name ?? undefined)
      : this.emailService.sendRegistrationOtpEmail(email, otp);

    emailPromise.catch((err) => {
      this.logger.error(`Failed to send OTP email: ${describeError(err)}`);
      // Recorded so the ops check can alert when sign-in emails stop going out.
      this.errorLogService.log({
        source: 'auth',
        code: 'otp_email_failed',
        message: describeError(err),
        severity: 'error',
      });
    });

    return {
      message: 'A 6-digit verification code has been sent to your email.',
      isNewUser: !existingUser,
    };
  }

  /**
   * Per-address send limits, enforced in the database so they hold across PM2
   * workers and restarts: one code per OTP_RESEND_COOLDOWN_SECONDS and at most
   * OTP_MAX_SENDS_PER_WINDOW per OTP_SEND_WINDOW_MINUTES. Stops email bombing and
   * caps how many codes an attacker can cycle through for one account.
   */
  private async assertCanSendOtp(email: string): Promise<void> {
    const windowStart = addMinutes(new Date(), -OTP_SEND_WINDOW_MINUTES);
    const recent = await this.knex('registration_otps')
      .where('email', email)
      .andWhere('created_at', '>=', windowStart)
      .orderBy('created_at', 'desc')
      .select('created_at');

    if (recent.length === 0) return;

    const lastSentAt = new Date(recent[0].created_at).getTime();
    const cooldownLeft = Math.ceil((lastSentAt + OTP_RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000);
    if (cooldownLeft > 0) {
      throw new HttpException(
        { message: `Please wait ${cooldownLeft} seconds before requesting another code.`, retryAfterSeconds: cooldownLeft },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (recent.length >= OTP_MAX_SENDS_PER_WINDOW) {
      const oldest = new Date(recent[recent.length - 1].created_at).getTime();
      const waitSeconds = Math.max(1, Math.ceil((oldest + OTP_SEND_WINDOW_MINUTES * 60_000 - Date.now()) / 1000));
      const waitMinutes = Math.ceil(waitSeconds / 60);
      throw new HttpException(
        {
          message: `Too many codes requested. Please try again in ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
          retryAfterSeconds: waitSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Step 2: Verify the OTP.
   *
   * - If the user does not exist yet → create account, save niche, return tokens.
   * - If the user already exists → mark email verified (if not already), return tokens.
   */
  async verifyOtp(dto: VerifyOtpDto) {
    const email = dto.email.toLowerCase();

    const record = await this.knex('registration_otps')
      .where('email', email)
      .andWhere('used', false)
      .orderBy('created_at', 'desc')
      .first();

    if (!record) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    if (isExpired(record.expires_at)) {
      throw new BadRequestException('Verification code has expired. Please request a new one.');
    }

    if (Number(record.failed_attempts ?? 0) >= OTP_MAX_FAILED_ATTEMPTS) {
      throw new BadRequestException('Too many incorrect attempts. Please request a new code.');
    }

    const isValid = await bcrypt.compare(dto.otp, record.token);
    if (!isValid) {
      // Count the miss atomically; the code burns once it reaches the limit, so
      // parallel guessing cannot get more than a handful of tries per code.
      const [updated] = await this.knex('registration_otps')
        .where('id', record.id)
        .increment('failed_attempts', 1)
        .returning(['failed_attempts']);
      const attempts = Number(updated?.failed_attempts ?? OTP_MAX_FAILED_ATTEMPTS);
      if (attempts >= OTP_MAX_FAILED_ATTEMPTS) {
        await this.knex('registration_otps').where('id', record.id).update({ used: true });
        throw new BadRequestException('Too many incorrect attempts. Please request a new code.');
      }
      throw new BadRequestException('Invalid verification code');
    }

    // Invalidate the used OTP. The conditional update makes the code single use
    // even when two correct submissions race.
    const consumed = await this.knex('registration_otps')
      .where({ id: record.id, used: false })
      .andWhere('failed_attempts', '<', OTP_MAX_FAILED_ATTEMPTS)
      .update({ used: true });
    if (!consumed) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    // Resolve niche: prefer the one on the VerifyOtpDto, fall back to the one stored with the OTP
    const resolvedNicheId = dto.niche_id ?? record.niche_id ?? null;

    let user = await this.usersService.findByEmail(email);

    if (!user) {
      // New user — create account
      try {
        user = await this.knex.transaction(async (trx) => {
          const [newUser] = await trx('users')
            .insert({
              email,
              password: null,
              auth_provider: 'email_otp',
              email_verified: true,
              // Niche provided at signup → onboarding is done immediately
              onboarding_status: resolvedNicheId ? 'completed' : 'in_progress',
            })
            .returning('*');

          if (resolvedNicheId) {
            await trx('user_fields').insert({
              user_id: newUser.id,
              field_id: resolvedNicheId,
              is_primary: true,
            });
          }

          return newUser;
        });
      } catch (err: any) {
        // Race condition: another request created this user between our findByEmail
        // check and this INSERT (e.g. double-submit). Recover by fetching the existing row.
        if (err?.code === '23505') {
          user = await this.usersService.findByEmail(email);
          if (!user) throw err;
        } else {
          throw err;
        }
      }
    }

    // Re-enter the returning-user branch if we recovered from a race condition above
    if (user) {
      // Returning user — ensure email is verified
      if (!user.email_verified) {
        await this.usersService.update(user.id, { email_verified: true });
        user = (await this.usersService.findById(user.id))!;
      }

      // Attach niche if not already set and advance onboarding status
      if (resolvedNicheId) {
        const existingField = await this.knex('user_fields')
          .where('user_id', user.id)
          .andWhere('is_primary', true)
          .first();

        if (!existingField) {
          await this.knex('user_fields').insert({
            user_id: user.id,
            field_id: resolvedNicheId,
            is_primary: true,
          });
          // Niche just selected — mark onboarding complete
          await this.usersService.update(user.id, { onboarding_status: 'completed' });
          user = (await this.usersService.findById(user.id))!;
        }
      }
    }

    const tokens = await this.generateTokens(user!);

    return {
      user: this.usersService.sanitizeUser(user!),
      ...tokens,
    };
  }

  /**
   * Clerk OAuth sync — called by the frontend after the user completes Clerk's
   * OAuth flow.  We verify the Clerk session token, then find-or-create the
   * matching user in our own database and issue our own JWT pair.
   *
   * This ensures a single "user" record regardless of whether someone signed in
   * via Clerk OAuth or the email-OTP flow.
   */
  async clerkSync(dto: ClerkSyncDto) {
    if (!this.clerkClient) {
      throw new BadRequestException('Clerk integration is not configured on this server');
    }

    let clerkPayload: { sub: string };
    try {
      clerkPayload = await verifyClerkToken(dto.clerkToken, { secretKey: this.clerkSecretKey! }) as { sub: string };
    } catch {
      throw new UnauthorizedException('Invalid Clerk session token');
    }

    const clerkUserId = clerkPayload.sub;

    // Fetch the full user profile from Clerk so we have email + name
    const clerkUser = await this.clerkClient.users.getUser(clerkUserId);
    const primaryEmail = clerkUser.emailAddresses.find(
      (e) => e.id === clerkUser.primaryEmailAddressId,
    )?.emailAddress?.toLowerCase();

    if (!primaryEmail) {
      throw new BadRequestException('Clerk account has no verified email address');
    }

    // 1. Try to find by clerk_user_id first (fastest path for returning OAuth users)
    let user = await this.usersService.findByClerkId(clerkUserId);

    if (!user) {
      // 2. Try to find by email (merges with an existing email-OTP account)
      user = await this.usersService.findByEmail(primaryEmail);

      if (user) {
        // Link the Clerk ID to the existing account
        user = await this.usersService.update(user.id, {
          clerk_user_id: clerkUserId,
          auth_provider: 'clerk_oauth',
          email_verified: true,
          avatar_url: user.avatar_url ?? (clerkUser.imageUrl || undefined),
        });
      } else {
        // 3. Brand-new user via OAuth — guard against duplicate-key if findByEmail
        //    missed the row (case mismatch on older records, or a race condition).
        try {
          user = await this.knex.transaction(async (trx) => {
            const [newUser] = await trx('users')
              .insert({
                email: primaryEmail,
                password: null,
                name: `${clerkUser.firstName ?? ''} ${clerkUser.lastName ?? ''}`.trim() || null,
                auth_provider: 'clerk_oauth',
                clerk_user_id: clerkUserId,
                avatar_url: clerkUser.imageUrl || null,
                email_verified: true,
                onboarding_status: dto.niche_id ? 'completed' : 'in_progress',
              })
              .returning('*');

            if (dto.niche_id) {
              await trx('user_fields').insert({
                user_id: newUser.id,
                field_id: dto.niche_id,
                is_primary: true,
              });
            }

            return newUser;
          });
        } catch (err: any) {
          if (err?.code === '23505') {
            // Unique constraint on email — an account already exists under this address
            // but wasn't found by the earlier lookups (likely a case-mismatch in the DB).
            // Recover by fetching the existing record with a case-insensitive query and
            // linking the Clerk identity so future logins skip this fallback path.
            const existing = await this.knex('users')
              .whereRaw('LOWER("email") = ?', [primaryEmail])
              .whereNull('deleted_at')
              .first();

            if (!existing) {
              throw new ConflictException(
                'An account with this email already exists. Please sign in with your email instead.',
              );
            }

            user = await this.usersService.update(existing.id, {
              clerk_user_id: clerkUserId,
              auth_provider: 'clerk_oauth',
              email_verified: true,
              avatar_url: existing.avatar_url ?? (clerkUser.imageUrl || undefined),
            });
          } else {
            throw err;
          }
        }
      }
    }

    const tokens = await this.generateTokens(user!);

    return {
      user: this.usersService.sanitizeUser(user!),
      ...tokens,
    };
  }

  async refreshToken(dto: RefreshTokenDto) {
    const storedToken = await this.knex('refresh_tokens')
      .where('token', dto.refreshToken)
      .andWhere('revoked', false)
      .first();

    if (!storedToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (isExpired(storedToken.expires_at)) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    const user = await this.usersService.findById(storedToken.user_id);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    await this.knex('refresh_tokens')
      .where('id', storedToken.id)
      .update({ revoked: true });

    return this.generateTokens(user);
  }

  async logout(userId: string, refreshToken: string) {
    await this.knex('refresh_tokens')
      .where('user_id', userId)
      .andWhere('token', refreshToken)
      .update({ revoked: true });

    return { message: 'Logged out successfully' };
  }

  /** Dev-only: issue a token pair for any user by ID (blocked in production). */
  async devIssueToken(userId: string) {
    // Fail closed: a staging box or a server started without NODE_ENV must not
    // hand out logins for arbitrary user ids. Needs an explicit opt-in as well.
    if (
      this.configService.get('NODE_ENV') === 'production' ||
      this.configService.get('ALLOW_DEV_TOKEN') !== 'true'
    ) {
      throw new UnauthorizedException('Not available');
    }
    if (!userId) throw new UnauthorizedException('userId is required');
    const user = await this.usersService.findById(userId);
    if (!user) throw new UnauthorizedException(`No user found with id: ${userId}`);
    return this.generateTokens(user);
  }

  async generateTokens(user: User) {
    const payload = { sub: user.id, email: user.email };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get('jwt.secret'),
      expiresIn: this.configService.get('jwt.expiresIn'),
    });

    const refreshToken = generateToken(64);
    const refreshExpiresIn = this.configService.get('jwt.refreshExpiresIn');
    const expiresAt = addDays(new Date(), parseInt(refreshExpiresIn) || 30);

    await this.knex('refresh_tokens').insert({
      user_id: user.id,
      token: refreshToken,
      expires_at: expiresAt,
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: this.configService.get('jwt.expiresIn'),
    };
  }
}
