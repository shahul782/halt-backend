import { logger } from '../core/logger.js';

/**
 * Notification port for push, SMS and WhatsApp. The dev implementation logs.
 * Swap `deliver` for the real providers (WhatsApp Business API, an SMS gateway,
 * FCM) without changing callers.
 */
async function deliver({ channel, to, template, data }) {
  logger.info({ channel, to, template, data }, 'notification (dev: not sent)');
}

/** Sends one message on each channel the user has switched on. */
export async function notifyUser(user, template, data) {
  const prefs = user.notify ?? {};
  const jobs = [];
  if (prefs.whatsapp && user.phone) jobs.push(deliver({ channel: 'whatsapp', to: user.phone, template, data }));
  if (prefs.sms && user.phone) jobs.push(deliver({ channel: 'sms', to: user.phone, template, data }));
  if (prefs.push) jobs.push(deliver({ channel: 'push', to: user.id, template, data }));
  await Promise.all(jobs);
}

export const sendOtp = (channel, to, code) => deliver({ channel, to, template: 'otp', data: { code } });

/**
 * Emails a set-password link (purpose: 'reset' or 'invite').
 * Dev: logged only. In production connect an email provider here.
 */
export const sendPasswordLink = (email, purpose, link) => deliver({ channel: 'email', to: email, template: `password_${purpose}`, data: { link } });
