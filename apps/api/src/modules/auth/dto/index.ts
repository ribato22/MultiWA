// MultiWA Gateway API - Auth DTOs
// apps/api/src/modules/auth/dto/index.ts

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'password123' })
  @IsString()
  @MinLength(6)
  password: string;
}

export class RegisterDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'ChangeMe1234!' })
  @IsString()
  @MinLength(12, { message: 'Password must be at least 12 characters' })
  password: string;

  @ApiProperty({ example: 'John Doe' })
  @IsString()
  name: string;

  @ApiProperty({ example: 'My Company' })
  @IsString()
  organizationName: string;

  @ApiPropertyOptional({
    example: 'Asia/Jakarta',
    description: "The new organization's IANA time zone, the browser's. One this server does not know leaves Asia/Jakarta.",
  })
  @IsOptional()
  @IsString()
  timezone?: string;
}

export class TokenResponseDto {
  @ApiProperty()
  accessToken: string;

  @ApiProperty()
  refreshToken: string;

  @ApiProperty({ example: 604800 })
  expiresIn: number;

  @ApiProperty()
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
    organizationId: string;
    isServerOwner?: boolean;
  };
}

/** The second step of a sign-in with 2FA: the token the password step gave, and a code. */
export class Verify2FADto {
  @ApiProperty({ description: 'The twoFactorToken that POST /auth/login answered with. It lasts 5 minutes.' })
  @IsString()
  @IsNotEmpty()
  twoFactorToken: string;

  @ApiProperty({ example: '123456', description: 'A code from the authenticator app, or a backup code' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  token: string;
}

export class TwoFactorCodeDto {
  @ApiProperty({ example: '123456', description: 'A code from the authenticator app' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  token: string;
}

export class RefreshTokenDto {
  @ApiProperty({ description: 'The refresh token the last sign-in or refresh answered with' })
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  currentPassword: string;

  @ApiProperty({ example: 'ChangeMe1234!', minLength: 12 })
  @IsString()
  @MinLength(12, { message: 'New password must be at least 12 characters' })
  newPassword: string;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail()
  email: string;
}

export class ResetPasswordDto {
  @ApiProperty({ description: 'The token in the reset link, after `#token=`' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  token: string;

  @ApiProperty({ example: 'ChangeMe1234!', minLength: 12 })
  @IsString()
  @MinLength(12, { message: 'Password must be at least 12 characters' })
  password: string;
}

/** What a user changes of their own account: the name the team sees, on the chats they hold and in the members list. */
export class UpdateMeDto {
  @ApiProperty({ example: 'Budi Santoso', maxLength: 100 })
  @IsString()
  @Matches(/\S/, { message: 'name must not be empty' })
  @MaxLength(100)
  name: string;
}

/** The notifications a user gets. Each is on unless set to false; a save replaces them all. */
export class UpdatePreferencesDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notifyOnMessage?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notifyOnConnect?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notifyOnDisconnect?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() emailNotifications?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pushNotifications?: boolean;
}

/** The account's password, asked again before a step that weakens the sign-in or erases the account (turning 2FA off, new backup codes, GDPR erasure). */
export class PasswordConfirmDto {
  @ApiProperty({ description: "The signed-in user's current password" })
  @IsString()
  @IsNotEmpty()
  password: string;
}
