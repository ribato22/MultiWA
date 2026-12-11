import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

// What Settings → Storage and Settings → Email send. A secret sent back masked (with '••••') keeps the stored one.
export class StorageConfigDto {
  @ApiProperty({ enum: ['local', 's3'] }) @IsIn(['local', 's3']) type: 'local' | 's3';
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2048) s3Endpoint?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) s3Bucket?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) s3Region?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) s3AccessKey?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) s3SecretKey?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() s3ForcePathStyle?: boolean;
}

export class SmtpConfigDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) host?: string;
  @ApiPropertyOptional({ default: 587 }) @IsOptional() @IsInt() @Min(1) @Max(65535) port?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) user?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) pass?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(320) from?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() secure?: boolean;
}
