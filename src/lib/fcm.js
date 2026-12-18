import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;

function normalizePrivateKey(raw) {
  let pem = String(raw || '')
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim();
  pem = pem
    .replace(/-----BEGIN\s*PRIVATE\s*KEY-----/gi, '-----BEGIN PRIVATE KEY-----')
    .replace(/-----END\s*PRIVATE\s*KEY-----/gi, '-----END PRIVATE KEY-----')
    .replace(
      /-----BEGIN\s*RSA\s*PRIVATE\s*KEY-----/gi,
      '-----BEGIN RSA PRIVATE KEY-----',
    )
    .replace(
      /-----END\s*RSA\s*PRIVATE\s*KEY-----/gi,
      '-----END RSA PRIVATE KEY-----',
    );
  pem = pem
    .replace(/(-----BEGIN [A-Z ]+-----)\s*/g, '$1\n')
    .replace(/\s*(-----END [A-Z ]+-----)/g, '\n$1');
  return crypto.createPrivateKey({ key: pem, format: 'pem' });
}

function getFirebaseCredentials() {
  const rawJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      const jsonStr = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: normalizePrivateKey(parsed.private_key),
        };
      }
    } catch (err) {
      console.error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON:', err.message);
    }
  }

  const projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const rawPrivateKey = String(process.env.FIREBASE_PRIVATE_KEY || '').trim();
  if (projectId && clientEmail && rawPrivateKey) {
    return {
      projectId,
      clientEmail,
      privateKey: normalizePrivateKey(rawPrivateKey),
    };
  }
  return null;
}

async function getGoogleAccessToken(creds) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedAccessTokenExpiresAt - 60 > nowSec) {
    return cachedAccessToken;
  }

  const assertion = jwt.sign(
    {
      iss: creds.clientEmail,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    },
    creds.privateKey,
    { algorithm: 'RS256' },
  );

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || 'Could not obtain FCM token.');
  }
  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiresAt = nowSec + (Number(data.expires_in) || 3600);
  return cachedAccessToken;
}

export function isFcmConfigured() {
  return getFirebaseCredentials() !== null;
}

export async function sendFcmNotification({
  token,
  title,
  body,
  data = {},
}) {
  const creds = getFirebaseCredentials();
  if (!creds) {
    return { ok: false, notConfigured: true };
  }
  if (!token) {
    return { ok: false, missingToken: true };
  }

  const accessToken = await getGoogleAccessToken(creds);
  const res = await fetch(
    `https://fcm.googleapis.com/v1/projects/${creds.projectId}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          token,
          notification: { title, body },
          data: Object.fromEntries(
            Object.entries(data).map(([k, v]) => [String(k), String(v ?? '')]),
          ),
          android: {
            priority: 'HIGH',
            notification: {
              channel_id: 'youtify_invites',
            },
          },
        },
      }),
      signal: AbortSignal.timeout(8000),
    },
  );

  if (res.ok) {
    return { ok: true };
  }

  const errPayload = await res.json().catch(() => ({}));
  const errStatus = errPayload?.error?.status || '';
  const unregistered =
    res.status === 404 ||
    errStatus === 'UNREGISTERED' ||
    errStatus === 'NOT_FOUND';
  return {
    ok: false,
    unregistered,
    error: errPayload?.error?.message || `FCM failed (${res.status})`,
  };
}
