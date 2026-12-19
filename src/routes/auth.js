import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { sendOtpEmail } from '../lib/mailer.js';
import { requireAuth } from '../middleware/auth.js';
import {
  generateOtpCode,
  hashOtpCode,
  hashPassword,
  isValidEmail,
  normalizeEmail,
  safeEqualHex,
  serializeUser,
  signAccessToken,
  signOtpVerificationToken,
  verifyPassword,
  verifyToken,
} from '../lib/security.js';

export const authRouter = Router();

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 30 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function parseOtpPurpose(raw) {
  if (raw === 'login') return 'login';
  if (raw === 'reset') return 'reset';
  return 'signup';
}

authRouter.post('/request-otp', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const purpose = parseOtpPurpose(req.body?.purpose);

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (purpose === 'signup' && existingUser) {
      return res.status(409).json({
        error: 'An account with this email already exists. Please log in.',
      });
    }
    if ((purpose === 'login' || purpose === 'reset') && !existingUser) {
      return res.status(404).json({
        error: 'No account found with this email.',
      });
    }

    const recentOtp = await prisma.emailOtp.findFirst({
      where: { email, purpose, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (
      recentOtp &&
      Date.now() - recentOtp.createdAt.getTime() < OTP_COOLDOWN_MS
    ) {
      const waitSeconds = Math.ceil(
        (OTP_COOLDOWN_MS - (Date.now() - recentOtp.createdAt.getTime())) / 1000,
      );
      return res.status(429).json({
        error: `Please wait ${waitSeconds}s before requesting a new code.`,
      });
    }

    const code = generateOtpCode();
    const codeHash = hashOtpCode(email, code);

    await prisma.emailOtp.create({
      data: {
        email,
        purpose,
        codeHash,
        expiresAt: new Date(Date.now() + OTP_TTL_MS),
      },
    });

    const mailResult = await sendOtpEmail({ to: email, code });

    return res.json({
      message: mailResult.delivered
        ? 'Verification code sent to your email.'
        : 'Verification code generated (configure SMTP_* in server/.env to deliver real emails).',
      ...(mailResult.devCode ? { devOtp: mailResult.devCode } : {}),
    });
  } catch (err) {
    console.error('request-otp error:', err);
    return res.status(500).json({ error: 'Could not send verification code.' });
  }
});

authRouter.post('/verify-otp', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || '').trim();
    const purpose = parseOtpPurpose(req.body?.purpose);

    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return res
        .status(400)
        .json({ error: 'Enter a valid email and 6-digit code.' });
    }

    const otp = await prisma.emailOtp.findFirst({
      where: { email, purpose, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!otp) {
      return res.status(400).json({
        error: 'No active verification code found. Request a new one.',
      });
    }

    if (otp.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({
        error: 'This code has expired. Request a new verification code.',
      });
    }

    if (otp.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        error: 'Too many incorrect attempts. Request a new verification code.',
      });
    }

    const candidateHash = hashOtpCode(email, code);
    if (!safeEqualHex(candidateHash, otp.codeHash)) {
      await prisma.emailOtp.update({
        where: { id: otp.id },
        data: { attempts: { increment: 1 } },
      });
      return res.status(400).json({ error: 'Incorrect verification code.' });
    }

    await prisma.emailOtp.update({
      where: { id: otp.id },
      data: { verifiedAt: new Date() },
    });

    if (purpose === 'login') {
      const user = await prisma.user.findUnique({ where: { email } });
      if (!user) {
        return res.status(404).json({ error: 'Account not found.' });
      }
      await prisma.emailOtp.update({
        where: { id: otp.id },
        data: { consumedAt: new Date() },
      });
      return res.json({
        token: signAccessToken(user),
        user: serializeUser(user),
      });
    }

    return res.json({
      verificationToken: signOtpVerificationToken(otp.id, email),
    });
  } catch (err) {
    console.error('verify-otp error:', err);
    return res.status(500).json({ error: 'Verification failed.' });
  }
});

const DISPLAY_NAME_REGEX = /^[a-zA-Z.-]+$/;

async function validateDisplayName(rawName, { excludeUserId } = {}) {
  const name = String(rawName || '').trim();
  if (name.length < 2 || name.length > 60) {
    return {
      error: 'Display name must be between 2 and 60 characters.',
      status: 400,
    };
  }
  if (!DISPLAY_NAME_REGEX.test(name)) {
    return {
      error: 'Display name can only use a-z, A-Z, . and - (no spaces).',
      status: 400,
    };
  }
  const existing = await prisma.user.findFirst({
    where: {
      name: { equals: name, mode: 'insensitive' },
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
    select: { id: true },
  });
  if (existing) {
    return { error: 'That display name is already taken.', status: 409 };
  }
  return { name };
}

authRouter.post('/register', async (req, res) => {
  try {
    const verificationToken = String(req.body?.verificationToken || '');
    const password = String(req.body?.password || '');

    if (!verificationToken) {
      return res.status(400).json({ error: 'Email verification is required.' });
    }
    const nameCheck = await validateDisplayName(req.body?.name);
    if (nameCheck.error) {
      return res.status(nameCheck.status).json({ error: nameCheck.error });
    }
    const name = nameCheck.name;
    if (password.length < 8) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters.',
      });
    }

    let payload;
    try {
      payload = verifyToken(verificationToken);
    } catch {
      return res.status(401).json({
        error: 'Verification expired. Please verify your email again.',
      });
    }

    if (
      payload?.purpose !== 'otp_verified' ||
      !payload?.otpId ||
      !payload?.email
    ) {
      return res.status(401).json({ error: 'Invalid verification token.' });
    }

    const email = normalizeEmail(payload.email);

    const user = await prisma.$transaction(async (tx) => {
      const otp = await tx.emailOtp.findUnique({ where: { id: payload.otpId } });
      if (!otp || otp.email !== email || !otp.verifiedAt || otp.consumedAt) {
        throw new Error('OTP_INVALID');
      }

      const existing = await tx.user.findUnique({ where: { email } });
      if (existing) {
        throw new Error('EMAIL_TAKEN');
      }

      await tx.emailOtp.update({
        where: { id: otp.id },
        data: { consumedAt: new Date() },
      });

      return tx.user.create({
        data: {
          email,
          name,
          passwordHash: hashPassword(password),
          emailVerified: true,
        },
      });
    });

    return res.status(201).json({
      token: signAccessToken(user),
      user: serializeUser(user),
    });
  } catch (err) {
    if (err?.message === 'OTP_INVALID') {
      return res.status(401).json({
        error: 'Verification already used or invalid. Please request a new code.',
      });
    }
    if (err?.message === 'EMAIL_TAKEN') {
      return res.status(409).json({
        error: 'An account with this email already exists.',
      });
    }
    console.error('register error:', err);
    return res.status(500).json({ error: 'Could not create account.' });
  }
});

authRouter.post('/login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');

    if (!isValidEmail(email) || !password) {
      return res
        .status(400)
        .json({ error: 'Enter your email and password.' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    return res.json({
      token: signAccessToken(user),
      user: serializeUser(user),
    });
  } catch (err) {
    console.error('login error:', err);
    return res.status(500).json({ error: 'Could not log in.' });
  }
});

authRouter.post('/reset-password', async (req, res) => {
  try {
    const verificationToken = String(req.body?.verificationToken || '');
    const password = String(req.body?.password || '');

    if (!verificationToken) {
      return res.status(400).json({ error: 'Email verification is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters.',
      });
    }

    let payload;
    try {
      payload = verifyToken(verificationToken);
    } catch {
      return res.status(401).json({
        error: 'Verification expired. Please request a new code.',
      });
    }

    if (
      payload?.purpose !== 'otp_verified' ||
      !payload?.otpId ||
      !payload?.email
    ) {
      return res.status(401).json({ error: 'Invalid verification token.' });
    }

    const email = normalizeEmail(payload.email);

    const user = await prisma.$transaction(async (tx) => {
      const otp = await tx.emailOtp.findUnique({ where: { id: payload.otpId } });
      if (
        !otp ||
        otp.email !== email ||
        otp.purpose !== 'reset' ||
        !otp.verifiedAt ||
        otp.consumedAt
      ) {
        throw new Error('OTP_INVALID');
      }

      const existing = await tx.user.findUnique({ where: { email } });
      if (!existing) {
        throw new Error('USER_NOT_FOUND');
      }

      await tx.emailOtp.update({
        where: { id: otp.id },
        data: { consumedAt: new Date() },
      });

      return tx.user.update({
        where: { id: existing.id },
        data: { passwordHash: hashPassword(password) },
      });
    });

    return res.json({
      message: 'Password updated successfully.',
      token: signAccessToken(user),
      user: serializeUser(user),
    });
  } catch (err) {
    if (err?.message === 'OTP_INVALID') {
      return res.status(401).json({
        error: 'Verification already used or invalid. Please request a new code.',
      });
    }
    if (err?.message === 'USER_NOT_FOUND') {
      return res.status(404).json({ error: 'Account not found.' });
    }
    console.error('reset-password error:', err);
    return res.status(500).json({ error: 'Could not update password.' });
  }
});

authRouter.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.auth.userId },
    });
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }
    return res.json({ user: serializeUser(user) });
  } catch (err) {
    console.error('me error:', err);
    return res.status(500).json({ error: 'Could not load profile.' });
  }
});

authRouter.patch('/me', requireAuth, async (req, res) => {
  try {
    const data = {};
    if (req.body?.name !== undefined) {
      const nameCheck = await validateDisplayName(req.body.name, {
        excludeUserId: req.auth.userId,
      });
      if (nameCheck.error) {
        return res.status(nameCheck.status).json({ error: nameCheck.error });
      }
      data.name = nameCheck.name;
    }
    if (req.body?.avatarUrl !== undefined) {
      const rawUrl = String(req.body.avatarUrl ?? '').trim();
      if (!rawUrl) {
        data.avatarUrl = null;
      } else {
        if (rawUrl.length > 1000) {
          return res.status(400).json({
            error: 'Image link is too long.',
          });
        }
        let parsed;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return res.status(400).json({
            error: 'Please enter a valid http/https image link.',
          });
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({
            error: 'Please enter a valid http/https image link.',
          });
        }
        data.avatarUrl = parsed.toString();
      }
    }
    if (Object.keys(data).length === 0) {
      return res.status(400).json({ error: 'Nothing to update.' });
    }
    const user = await prisma.user.update({
      where: { id: req.auth.userId },
      data,
    });
    return res.json({ user: serializeUser(user) });
  } catch (err) {
    if (err?.code === 'P2002') {
      return res
        .status(409)
        .json({ error: 'That display name is already taken.' });
    }
    console.error('update me error:', err);
    return res.status(500).json({ error: 'Could not update profile.' });
  }
});

authRouter.post('/played', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.update({
      where: { id: req.auth.userId },
      data: { playedCount: { increment: 1 } },
      select: { playedCount: true },
    });
    return res.json({ playedCount: user.playedCount });
  } catch (err) {
    console.error('increment played error:', err);
    return res.status(500).json({ error: 'Could not update played count.' });
  }
});

authRouter.post('/fcm-token', requireAuth, async (req, res) => {
  try {
    const raw = req.body?.token;
    const token =
      typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
    if (token && token.length > 512) {
      return res.status(400).json({ error: 'Invalid FCM token.' });
    }
    if (token) {
      // Ensure a device token belongs only to the currently logged-in account.
      await prisma.user.updateMany({
        where: { fcmToken: token, id: { not: req.auth.userId } },
        data: { fcmToken: null },
      });
    }
    await prisma.user.update({
      where: { id: req.auth.userId },
      data: { fcmToken: token },
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('update fcm token error:', err);
    return res.status(500).json({ error: 'Could not update notification token.' });
  }
});
