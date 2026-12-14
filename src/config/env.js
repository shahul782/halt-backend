import { z } from 'zod';

const bool = (def) =>
  z
    .enum(['true', 'false'])
    .default(def)
    .transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().int().default(10),

  JWT_ACCESS_SECRET: z.string().min(32),
  // JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_ACCESS_TTL: z.string().default('2h'),
  // JWT_ACCESS_TTL=
  REFRESH_TTL_DAYS: z.coerce.number().int().default(30),
  PASS_SECRET: z.string().min(16),
  STORAGE_SIGNING_SECRET: z.string().min(16),

  OTP_DEV_ECHO: bool('false'),
  OTP_TTL_SECONDS: z.coerce.number().int().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().default(5),

  // Password login, forgot password and staff invites
  FRONTEND_URL: z.string().default('http://localhost:5173'),
  RESET_TTL_MINUTES: z.coerce.number().int().default(30),
  INVITE_TTL_HOURS: z.coerce.number().int().default(48),
  LOGIN_MAX_FAILURES: z.coerce.number().int().default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().default(15),

  HOLD_TTL_MINUTES: z.coerce.number().int().default(10),
  PAYMENT_WINDOW_MINUTES: z.coerce.number().int().default(15),
  DEFAULT_COMMISSION_BPS: z.coerce.number().int().default(1200),
  GST_BPS_ROOM: z.coerce.number().int().default(1200),
  GST_BPS_BIKE: z.coerce.number().int().default(1800),
  GST_BPS_PARKING: z.coerce.number().int().default(1800),
  DEPOSIT_RELEASE_HOURS: z.coerce.number().int().default(24),
  PARKING_EXIT_HOUR_IST: z.coerce.number().int().min(0).max(23).default(12),

  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default('dev-webhook-secret'),
  TELEMATICS_WEBHOOK_SECRET: z.string().default('dev-telematics-secret'),
  WHATSAPP_WEBHOOK_SECRET: z.string().default('dev-whatsapp-secret'),

  STORAGE_BASE_URL: z.string().default('http://localhost:9000/uploads'),
  CORS_ORIGINS: z.string().default(''),
  OPS_IP_ALLOWLIST: z.string().default(''),
}).refine(
    (config) =>
      config.NODE_ENV !== 'production' || !config.OTP_DEV_ECHO,
    {
      message: 'OTP_DEV_ECHO must be false in production',
      path: ['OTP_DEV_ECHO'],
    },
  );

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  corsOrigins: parsed.data.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
  opsAllowlist: parsed.data.OPS_IP_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean),
  gstBps: {
    room: parsed.data.GST_BPS_ROOM,
    bike: parsed.data.GST_BPS_BIKE,
    parking: parsed.data.GST_BPS_PARKING,
  },
  paymentsLive: Boolean(parsed.data.RAZORPAY_KEY_ID && parsed.data.RAZORPAY_KEY_SECRET),
};
