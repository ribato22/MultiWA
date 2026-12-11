// MultiWA Gateway Core - phone numbers
// packages/core/src/value-objects/phone-number.ts

declare const process: { env: Record<string, string | undefined> };

/**
 * The country code a number's leading 0 (a local trunk prefix) stands for: the digits of DEFAULT_COUNTRY_CODE, else
 * Indonesia's 62. Read on every call.
 */
export function defaultCountryCode(): string {
  return (process.env.DEFAULT_COUNTRY_CODE ?? '').replace(/\D/g, '') || '62';
}

/**
 * A phone number as it is sent to and stored: its digits only, a leading 0 read as the default country code. Any other
 * number keeps the country code it was typed with.
 */
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.startsWith('0') ? defaultCountryCode() + digits.slice(1) : digits;
}
