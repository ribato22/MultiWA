import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class TestIntegrationDto {
  @ApiProperty({ enum: ['typebot', 'chatwoot'] }) @IsIn(['typebot', 'chatwoot']) type: 'typebot' | 'chatwoot';
}
