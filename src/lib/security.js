import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtpCode(email, code) {
  return crypto
    .createHmac('sha256', env.otpSecret)
    .update(`${normalizeEmail(email)}:${String(code).trim()}`)
    .digest('hex');
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash || '').split(':');
  if (!salt || !keyHex) return false;
  const derivedHex = crypto.scryptSync(password, salt, 64).toString('hex');
  return safeEqualHex(derivedHex, keyHex);
}

export function signAccessToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email },
    env.jwtSecret,
    { expiresIn: '30d' },
  );
}

export function signOtpVerificationToken(otpId, email) {
  return jwt.sign(
    { purpose: 'otp_verified', otpId, email: normalizeEmail(email) },
    env.jwtSecret,
    { expiresIn: '15m' },
  );
}

export function verifyToken(token) {
  return jwt.verify(token, env.jwtSecret);
}

export function serializeUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    playedCount: user.playedCount ?? 0,
    avatarUrl: user.avatarUrl ?? null,
    createdAt: user.createdAt,
  };
}
