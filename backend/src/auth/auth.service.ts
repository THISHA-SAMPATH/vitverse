import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import bcrypt = require('bcryptjs');
import { randomInt, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto, LoginDto } from './auth.dto';
import { Role } from '@prisma/client';
import { EmailService } from '../email/email.service';

const MAX_OTP_ATTEMPTS = 5;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  // In production, store OTPs in Redis with TTL
  private otpStore = new Map<string, { otp: string; expiresAt: Date; attempts: number }>();

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private email: EmailService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) throw new ConflictException('Email already registered');

    if (dto.regNumber) {
      const existingReg = await this.prisma.user.findUnique({ where: { regNumber: dto.regNumber } });
      if (existingReg) throw new ConflictException('Registration number already used');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        name: dto.name,
        passwordHash,
        campus: dto.campus,
        regNumber: dto.regNumber,
        department: dto.department,
        role: this.determineRole(dto.email),
        isVerified: false,
      },
      select: { id: true, email: true, name: true, campus: true, role: true },
    });

    // Send OTP (in prod: send email)
    const otp = await this.generateAndSendOtp(user.email);

    return {
      message: 'Registration successful. Verify your email with the OTP to activate your account.',
      userId: user.id,
      devOtp: this.config.get('NODE_ENV') === 'development' ? otp : undefined,
    };
  }

  async login(dto: LoginDto, ip?: string, device?: string) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid credentials');

    const passwordMatch = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordMatch) throw new UnauthorizedException('Invalid credentials');

    if (!user.isVerified) throw new UnauthorizedException('Please verify your email first');

    const tokens = await this.generateTokens(user.id, user.email, user.role);

    // Track device session
    await this.prisma.session.create({
      data: {
        userId: user.id,
        token: tokens.refreshToken,
        device,
        ip,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    // Update last active
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastActiveAt: new Date() },
    });

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        campus: user.campus,
        role: user.role,
        avatar: user.avatar,
        points: user.points,
      },
    };
  }

  async verifyOtp(email: string, otp: string) {
    const stored = this.otpStore.get(email);
    if (!stored) throw new BadRequestException('OTP not found or expired');
    if (new Date() > stored.expiresAt) throw new BadRequestException('OTP expired');
    if (stored.otp !== otp) {
      stored.attempts += 1;
      if (stored.attempts >= MAX_OTP_ATTEMPTS) {
        this.otpStore.delete(email);
        throw new BadRequestException('Too many wrong attempts. Please request a new OTP.');
      }
      throw new BadRequestException('Invalid OTP');
    }

    this.otpStore.delete(email);

    await this.prisma.user.update({
      where: { email },
      data: { isVerified: true },
    });

    return { message: 'Email verified successfully' };
  }

  async refreshTokens(refreshToken: string) {
    const session = await this.prisma.session.findUnique({ where: { token: refreshToken } });
    if (!session || new Date() > session.expiresAt) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user = await this.prisma.user.findUnique({ where: { id: session.userId } });
    if (!user || !user.isActive) throw new UnauthorizedException('User not found');

    const tokens = await this.generateTokens(user.id, user.email, user.role);

    // Rotate refresh token
    await this.prisma.session.update({
      where: { id: session.id },
      data: { token: tokens.refreshToken, expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
    });

    return tokens;
  }

  async logout(refreshToken: string) {
    await this.prisma.session.deleteMany({ where: { token: refreshToken } });
    return { message: 'Logged out successfully' };
  }

  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Same answer either way, so nobody can find out which emails are registered.
    const reply = { message: 'If this email is registered, an OTP has been sent.' };
    if (!user) return reply;

    // In prod: send password reset email
    await this.generateAndSendOtp(email);
    return reply;
  }

  private async generateTokens(userId: string, email: string, role: Role) {
    const accessPayload = { sub: userId, email, role, jti: randomUUID() };
    const refreshPayload = { sub: userId, email, role, jti: randomUUID(), type: 'refresh' };
    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(accessPayload, {
        secret: this.config.get('jwt.secret'),
        expiresIn: this.config.get('jwt.expiresIn'),
      }),
      this.jwt.signAsync(refreshPayload, {
        secret: this.config.get('jwt.secret') + '_refresh',
        expiresIn: this.config.get('jwt.refreshExpiresIn'),
      }),
    ]);
    return { accessToken, refreshToken };
  }

  private async generateAndSendOtp(email: string) {
    const otp = randomInt(100000, 1000000).toString();
    this.otpStore.set(email, { otp, expiresAt: new Date(Date.now() + 10 * 60 * 1000), attempts: 0 });

    // Find student name if exists
    const user = await this.prisma.user.findUnique({ where: { email }, select: { name: true } });
    const name = user?.name || 'User';

    // Call email service to send the OTP email
    await this.email.sendOtp({ name, email }, otp).catch((err) => {
      this.logger.error(`Failed to send verification OTP email: ${err.message}`);
    });

    // Never write OTPs to the logs of a real site.
    if (this.config.get('NODE_ENV') === 'development') {
      this.logger.debug(`OTP for ${email}: ${otp}`);
    }
    return otp;
  }

  private determineRole(email: string): Role {
    const domain = email.split('@')[1]?.toLowerCase();
    if (!domain) return Role.EXTERNAL;

    const vitDomains = [
      'vit.ac.in',
      'vitap.ac.in',
      'vitbhopal.ac.in',
      'vitstudent.ac.in',
      'chennai.vit.ac.in',
    ];

    const isVit = vitDomains.some((d) => domain.endsWith(d));
    return isVit ? Role.STUDENT : Role.EXTERNAL;
  }
}
