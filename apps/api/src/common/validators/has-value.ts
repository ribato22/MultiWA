import { ValidateIf } from 'class-validator';

/** For a column that must have a value: a key left out leaves it as it is, and a null is refused (Prisma's 500). */
export const HasValue = () => ValidateIf((_dto: unknown, value: unknown) => value !== undefined);
