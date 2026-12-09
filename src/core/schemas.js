import { z } from 'zod';

export const uuid = z.string().uuid();
export const phone = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{9,14}$/, 'Use international format, for example +919876543210');
export const email = z.string().trim().toLowerCase().email();
export const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password is too long')
  .regex(/[A-Za-z]/, 'Password needs at least one letter')
  .regex(/\d/, 'Password needs at least one number');
export const paise = z.number().int().nonnegative().max(100_000_000);
export const plate = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}\s?\d{1,2}\s?[A-Z]{0,3}\s?\d{1,4}$/, 'Enter a valid vehicle number, for example TN 00 AB 0000');

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), 'Not a real date');
export const date = isoDate;

export const MAX_DAYS = 30;

/** Adds the end-after-start and 30-day rules to any object with startDate and endDate. */
export const withDateRange = (shape) =>
  z
    .object(shape)
    .refine((v) => v.endDate > v.startDate, { message: 'End date must be after the start date', path: ['endDate'] })
    .refine((v) => (Date.parse(v.endDate) - Date.parse(v.startDate)) / 86_400_000 <= MAX_DAYS, {
      message: `A booking can be at most ${MAX_DAYS} days`,
      path: ['endDate'],
    });

export const pageQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const idParam = z.object({ id: uuid });
export const lineParam = z.object({ lineId: uuid });

export const geo = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
