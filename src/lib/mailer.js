import nodemailer from 'nodemailer';
import { env } from '../config/env.js';

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  if (env.smtpHost && env.smtpUser && env.smtpPass) {
    transporter = nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpPort === 465,
      auth: {
        user: env.smtpUser,
        pass: env.smtpPass,
      },
    });
  }
  return transporter;
}

export async function sendOtpEmail({ to, code }) {
  const smtp = getTransporter();
  if (!smtp) {
    // Dev fallback when SMTP credentials are not configured yet.
    console.log(`[DEV OTP] Email: ${to} | Code: ${code}`);
    return { delivered: false, devCode: env.isProd ? undefined : code };
  }

  await smtp.sendMail({
    from: env.smtpFrom,
    to,
    subject: `${code} is your Youtify verification code`,
    text: `Your Youtify verification code is ${code}. It expires in 10 minutes. If you did not request this, you can safely ignore this email.`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background:#121212; color:#ffffff; padding:32px; border-radius:12px; max-width:460px;">
        <h2 style="color:#1ed760; margin:0 0 12px;">Youtify</h2>
        <p style="margin:0 0 16px; color:#b3b3b3;">Use the verification code below to continue creating your account:</p>
        <div style="font-size:32px; font-weight:800; letter-spacing:8px; background:#242424; padding:16px 20px; border-radius:8px; text-align:center; color:#ffffff;">
          ${code}
        </div>
        <p style="margin:16px 0 0; font-size:12px; color:#b3b3b3;">This code expires in 10 minutes.</p>
      </div>
    `,
  });

  return { delivered: true };
}
