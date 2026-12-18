import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import { authRouter } from './routes/auth.js';
import { favoritesRouter } from './routes/favorites.js';
import { feedbackRouter } from './routes/feedback.js';
import { friendsRouter } from './routes/friends.js';
import { playlistsRouter } from './routes/playlists.js';
import { roomsRouter } from './routes/rooms.js';
import { youtubeRouter } from './routes/youtube.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet());

const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Mobile apps and curl/server-to-server requests send no Origin header.
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      if (!env.isProd && origin.startsWith('http://localhost')) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
  }),
);
app.use(express.json({ limit: '128kb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many auth attempts. Please try again later.' },
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification requests. Please wait 15 minutes.' },
});

const feedbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many feedback submissions. Please try again later.' },
});

app.use(apiLimiter);

app.get(['/', '/health', '/helth'], (_req, res) => {
  res.json({ ok: true });
});

app.use('/auth/request-otp', otpLimiter);
app.use('/auth/verify-otp', otpLimiter);
app.use('/auth', authLimiter, authRouter);
app.use('/favorites', favoritesRouter);
app.use('/friends', friendsRouter);
app.use('/playlists', playlistsRouter);
app.use('/rooms', roomsRouter);
app.use('/feedback', feedbackLimiter, feedbackRouter);
app.use('/youtube', youtubeRouter);

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload.' });
  }
  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  return res.status(500).json({ error: 'Internal server error.' });
});

if (process.env.VERCEL !== '1') {
  app.listen(env.port, () => {
    console.log(`Youtify auth server listening on http://localhost:${env.port}`);
  });
}

export default app;
