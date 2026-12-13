// MultiWA Gateway API - Auth Module
// apps/api/src/modules/auth/auth.module.ts

import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { TwoFactorService } from './two-factor.service';
import { SessionsService } from './sessions.service';
import { PasswordResetService } from './password-reset.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ApiKeyStrategy } from './strategies/api-key.strategy';
import { ProfilesModule } from '../profiles/profiles.module';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    // An owner who deletes their account deletes their organization's profiles as one profile is deleted.
    ProfilesModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get('JWT_SECRET'),
        signOptions: {
          expiresIn: config.get('JWT_EXPIRES_IN', '7d'),
        },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, TwoFactorService, SessionsService, PasswordResetService, JwtStrategy, ApiKeyStrategy],
  exports: [AuthService, TwoFactorService, SessionsService, JwtModule],
})
export class AuthModule {}
