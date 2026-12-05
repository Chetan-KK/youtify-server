import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load server/.env first, then fall back to root ../.env for local development.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const isProd =
  process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';

const jwtSecret =
  process.env.JWT_SECRET ||
  process.env.AUTH_JWT_SECRET ||
  (isProd ? '' : 'dev-only-change-jwt-secret-in-production');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required in environment variables.');
}

if (isProd && !jwtSecret) {
  throw new Error('JWT_SECRET is required in production.');
}

export const env = {
  port: Number(process.env.AUTH_PORT || process.env.PORT || 4000),
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret,
  otpSecret: process.env.OTP_SECRET || jwtSecret,
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: process.env.SMTP_FROM || 'Youtify <no-reply@youtify.app>',
  feedbackTo: process.env.FEEDBACK_EMAIL || 'test@example.com',
  youtubeApiKey: process.env.YOUTUBE_API_KEY || '',
  isProd,
};
