import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import { authRouter } from './routes/auth.js';
import { favoritesRouter } from './routes/favorites.js';

const app = express();

app.set('trust proxy', 1);
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

app.get(['/', '/health', '/helth'], (_req, res) => {
  res.json({ ok: true });
});

app.use('/auth', authLimiter, authRouter);
app.use('/favorites', favoritesRouter);

if (process.env.VERCEL !== '1') {
  app.listen(env.port, () => {
    console.log(`Youtify auth server listening on http://localhost:${env.port}`);
  });
}

export default app;
