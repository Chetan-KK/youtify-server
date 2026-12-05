import express from 'express';
import { sendFeedbackEmail } from '../lib/mailer.js';

export const feedbackRouter = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

feedbackRouter.post('/', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const message = String(req.body?.message || '').trim();

    if (!EMAIL_RE.test(email) || email.length > 160) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (message.length < 3 || message.length > 2000) {
      return res.status(400).json({
        error: 'Feedback message must be between 3 and 2000 characters.',
      });
    }

    await sendFeedbackEmail({ fromEmail: email, message });
    return res.json({ ok: true, message: 'Thank you! Your feedback has been sent.' });
  } catch (err) {
    console.error('feedback error:', err);
    return res.status(500).json({ error: 'Could not send feedback right now.' });
  }
});
