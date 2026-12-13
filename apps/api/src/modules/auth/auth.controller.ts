// MultiWA Gateway API - Auth Controller
// apps/api/src/modules/auth/auth.controller.ts

import { Controller, Post, Body, Get, Patch, Delete, UseGuards, Request, Param } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiForbiddenResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiAuthErrors, ApiValidationError, ApiNotFound } from '../../common/decorators/api-responses';
import { AuthService } from './auth.service';
import { TwoFactorService } from './two-factor.service';
import { SessionsService } from './sessions.service';
import { PasswordResetService } from './password-reset.service';
import {
  ChangePasswordDto,
  ForgotPasswordDto,
  LoginDto,
  PasswordConfirmDto,
  RefreshTokenDto,
  RegisterDto,
  ResetPasswordDto,
  TokenResponseDto,
  TwoFactorCodeDto,
  UpdateMeDto,
  UpdatePreferencesDto,
  Verify2FADto,
} from './dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { extractToken } from './bearer-token';
import { Roles } from './decorators/roles.decorator';
import { ANY_ROLES } from './roles';
import { AllowInDemo } from '../../common/guards/demo.guard';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly twoFactorService: TwoFactorService,
    private readonly sessionsService: SessionsService,
    private readonly passwordReset: PasswordResetService,
  ) {}

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: 'Register a new user and organization' })
  @ApiResponse({ status: 201, description: 'User registered successfully', type: TokenResponseDto })
  @ApiForbiddenResponse({ description: 'Registration is closed: ask an admin to add you' })
  @ApiValidationError()
  async register(@Body() dto: RegisterDto): Promise<TokenResponseDto> {
    return this.authService.register(dto);
  }

  @Get('registration')
  @ApiOperation({ summary: 'Whether a new account can be created (the dashboard shows "Create account" only then)' })
  @ApiResponse({ status: 200, description: '{ open: boolean }' })
  async registration() {
    return { open: await this.authService.registrationOpen() };
  }

  @Post('login')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @AllowInDemo()
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiResponse({ status: 200, description: 'Login successful (or requires 2FA)' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiValidationError()
  async login(
    @Body() dto: LoginDto,
    @Request() req: any,
  ) {
    const ip = req.ip || req.socket?.remoteAddress;
    const ua = req.headers?.['user-agent'];
    return this.authService.login(dto, ip, ua);
  }

  @Post('forgot-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({
    summary: 'Email a password reset link',
    description:
      'The link works once, for an hour. The answer is the same whether or not the address has an account, and one email a minute goes to an account at most. `email: false`: this server sends no email (no SMTP), so an owner or admin makes the link in the dashboard.',
  })
  @ApiResponse({ status: 201, description: '{ email: boolean }' })
  @ApiValidationError()
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.passwordReset.request(dto.email);
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: "Set a new password with a reset link's token", description: 'Spends the link and signs every session of the user out, refresh tokens included.' })
  @ApiResponse({ status: 201, description: 'Password changed' })
  @ApiResponse({ status: 400, description: 'The link is invalid, used or expired, or the password is shorter than 12 characters' })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.passwordReset.reset(dto.token, dto.password);
  }

  @Post('2fa/verify')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @AllowInDemo()
  @ApiOperation({ summary: 'Complete login with 2FA verification code' })
  @ApiResponse({ status: 200, description: 'Login successful', type: TokenResponseDto })
  @ApiResponse({ status: 401, description: 'Invalid 2FA code' })
  @ApiValidationError()
  async verify2FA(
    @Body() dto: Verify2FADto,
    @Request() req: any,
  ): Promise<TokenResponseDto> {
    const ip = req.ip || req.socket?.remoteAddress;
    const ua = req.headers?.['user-agent'];
    return this.authService.loginWith2FA(dto.twoFactorToken, dto.token, ip, ua);
  }

  @Post('refresh')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @AllowInDemo()
  @ApiOperation({ summary: 'Refresh access token', description: 'Exchanges a valid refresh token for a new access/refresh token pair.' })
  @ApiResponse({ status: 200, description: 'Token refreshed', type: TokenResponseDto })
  @ApiValidationError()
  async refresh(@Body() { refreshToken }: RefreshTokenDto): Promise<TokenResponseDto> {
    return this.authService.refreshToken(refreshToken);
  }

  @Post('logout')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout and revoke current session' })
  @ApiResponse({ status: 200, description: 'Logged out successfully' })
  @ApiAuthErrors()
  async logout(@Request() req: any) {
    const token = extractToken(req);
    if (token) {
      await this.authService.logout(token);
    }
    return { success: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiResponse({ status: 200, description: 'User profile' })
  @ApiAuthErrors()
  async me(@Request() req: any) {
    return this.authService.getProfile(req.user.id);
  }

  @Patch('me')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change your own name' })
  @ApiResponse({ status: 200, description: 'The user, as GET /auth/me answers' })
  @ApiValidationError()
  @ApiAuthErrors()
  async updateMe(@Request() req: any, @Body() body: UpdateMeDto) {
    return this.authService.updateMe(req.user.id, body);
  }

  @Get('preferences')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get notification preferences' })
  @ApiResponse({ status: 200, description: 'User preferences' })
  @ApiAuthErrors()
  async getPreferences(@Request() req: any) {
    return this.authService.getPreferences(req.user.id);
  }

  @Patch('preferences')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update notification preferences' })
  @ApiResponse({ status: 200, description: 'Preferences updated' })
  @ApiValidationError()
  @ApiAuthErrors()
  async updatePreferences(@Request() req: any, @Body() body: UpdatePreferencesDto) {
    return this.authService.updatePreferences(req.user.id, body);
  }

  @Post('change-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change user password', description: 'Signs every other session out, refresh tokens included.' })
  @ApiResponse({ status: 200, description: 'Password changed successfully' })
  @ApiResponse({ status: 400, description: 'Current password incorrect or new password too short' })
  @ApiValidationError()
  @ApiAuthErrors()
  async changePassword(
    @Request() req: any,
    @Body() body: ChangePasswordDto,
  ) {
    return this.authService.changePassword(req.user.id, body.currentPassword, body.newPassword, extractToken(req) ?? undefined);
  }

  @Delete('account')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete user account' })
  @ApiResponse({ status: 403, description: "The server's owner, while other organizations use this server" })
  @ApiResponse({ status: 200, description: 'Account deleted' })
  @ApiResponse({ status: 400, description: 'Password incorrect' })
  @ApiValidationError()
  @ApiAuthErrors()
  async deleteAccount(
    @Request() req: any,
    @Body() body: PasswordConfirmDto,
  ) {
    return this.authService.deleteAccount(req.user.id, body.password);
  }

  // ==========================================
  // Two-Factor Authentication Endpoints
  // ==========================================

  @Post('2fa/setup')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate 2FA setup QR code' })
  @ApiResponse({ status: 200, description: 'QR code and secret returned' })
  @ApiAuthErrors()
  async setup2FA(@Request() req: any) {
    return this.twoFactorService.setupTwoFactor(req.user.id);
  }

  @Post('2fa/enable')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Enable 2FA by verifying TOTP code' })
  @ApiResponse({ status: 200, description: '2FA enabled, backup codes returned' })
  @ApiValidationError()
  @ApiAuthErrors()
  async enable2FA(
    @Request() req: any,
    @Body() dto: TwoFactorCodeDto,
  ) {
    return this.twoFactorService.enableTwoFactor(req.user.id, dto.token);
  }

  @Post('2fa/disable')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Disable 2FA with password confirmation' })
  @ApiResponse({ status: 200, description: '2FA disabled' })
  @ApiValidationError()
  @ApiAuthErrors()
  async disable2FA(@Request() req: any, @Body() dto: PasswordConfirmDto) {
    await this.authService.confirmPassword(req.user.id, dto.password);
    await this.twoFactorService.disableTwoFactor(req.user.id);
    return { success: true, message: 'Two-factor authentication disabled' };
  }

  @Post('2fa/backup-codes')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Regenerate 2FA backup codes, with password confirmation' })
  @ApiResponse({ status: 200, description: 'New backup codes generated' })
  @ApiValidationError()
  @ApiAuthErrors()
  async regenerateBackupCodes(@Request() req: any, @Body() dto: PasswordConfirmDto) {
    await this.authService.confirmPassword(req.user.id, dto.password);
    return this.twoFactorService.regenerateBackupCodes(req.user.id);
  }

  // ==========================================
  // Session Management Endpoints
  // ==========================================

  @Get('sessions')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List all active sessions' })
  @ApiResponse({ status: 200, description: 'List of active sessions' })
  @ApiAuthErrors()
  async getSessions(@Request() req: any) {
    return this.sessionsService.getActiveSessions(req.user.id);
  }

  @Delete('sessions/:id')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke a specific session', description: "Signs that device out: its refresh tokens are revoked with it." })
  @ApiResponse({ status: 200, description: 'Session revoked' })
  @ApiNotFound('Session')
  @ApiAuthErrors()
  async revokeSession(
    @Request() req: any,
    @Param('id') sessionId: string,
  ) {
    await this.sessionsService.revokeSession(req.user.id, sessionId);
    return { success: true };
  }

  @Delete('sessions')
  @Roles(...ANY_ROLES)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke all other sessions', description: 'Revokes every session except the one making this request, and their refresh tokens.' })
  @ApiResponse({ status: 200, description: 'All other sessions revoked' })
  @ApiAuthErrors()
  async revokeAllSessions(@Request() req: any) {
    const count = await this.sessionsService.revokeAllSessions(req.user.id, extractToken(req) ?? undefined);
    return { success: true, revokedCount: count };
  }
}
