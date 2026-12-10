import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { API_KEY_SCOPES } from '../../auth/decorators/require-scope.decorator';

export class CreateApiKeyDto {
  @ApiProperty({ example: 'CRM sync', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @ApiPropertyOptional({
    description: 'What the key may do. None, or `*`, is everything its user may do.',
    enum: [...API_KEY_SCOPES, '*'],
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_SCOPES.length + 1)
  @IsIn([...API_KEY_SCOPES, '*'], { each: true })
  permissions?: string[];

  @ApiPropertyOptional({ description: 'Days until the key expires. Unset or 0: never.', minimum: 0, maximum: 3650 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  expiresInDays?: number;
}
