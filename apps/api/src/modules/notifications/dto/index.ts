import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNotEmpty, IsObject, IsString, MaxLength, ValidateNested } from 'class-validator';

export class PushKeysDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(256) p256dh: string;
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(256) auth: string;
}

/** A browser's PushSubscription, as `subscription.toJSON()` gives it. */
export class PushSubscriptionDto {
  @ApiProperty({ description: "The browser's push service URL: https, on a public host" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  endpoint: string;

  @ApiProperty({ type: PushKeysDto })
  @IsObject()
  @ValidateNested()
  @Type(() => PushKeysDto)
  keys: PushKeysDto;
}

export class PushEndpointDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(2048) endpoint: string;
}
