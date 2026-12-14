
import nodemailer from 'nodemailer';
import { logger } from '../core/logger.js';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.resend.com',
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE !== 'false',
  auth: {
    user: process.env.SMTP_USER || 'resend',
    pass: process.env.SMTP_PASS,
  },
});

const mailFrom = process.env.MAIL_FROM;

async function deliver({ channel, to, template, data }) {
  if (channel !== 'email') {
    logger.info({ channel, to, template }, 'Notification provider not configured');
    return;
  }

  if (!process.env.SMTP_PASS || !mailFrom) {
    throw new Error('SMTP_PASS or MAIL_FROM is missing');
  }

  let subject;
  let text;
  let html;

  if (template === 'otp') {
    subject = 'Your HALT verification code';
    text = `Your HALT OTP is ${data.code}. It expires in 5 minutes. Do not share this code.`;
    html = `
      <div style="font-family:Arial,sans-serif">
        <h2>HALT Email Verification</h2>
        <p>Your verification code is:</p>
        <h1 style="letter-spacing:6px">${data.code}</h1>
        <p>This code expires in 5 minutes.</p>
        <p>Please do not share this code with anyone.</p>
      </div>
    `;
  } else if (template.startsWith('password_')) {
    subject = 'HALT Password Setup';
    text = `Set your HALT password using this link: ${data.link}`;
    html = `
      <div style="font-family:Arial,sans-serif">
        <h2>HALT Password Setup</h2>
        <p>Use the following link to continue:</p>
        <a href="${data.link}">Set your password</a>
      </div>
    `;
  } else {
    throw new Error(`Unknown email template: ${template}`);
  }

  try {
    const result = await transporter.sendMail({
      from: mailFrom,
      to,
      subject,
      text,
      html,
    });

    logger.info({
      to,
      template,
      messageId: result.messageId,
    }, 'Email sent successfully');

    return result;
  } catch (error) {
    logger.error({
      to,
      template,
      error: error.message,
    }, 'Email delivery failed');

    throw error;
  }
}

export async function notifyUser(user, template, data) {
  const prefs = user.notify ?? {};
  const jobs = [];

  if (prefs.whatsapp && user.phone) {
    jobs.push(deliver({
      channel: 'whatsapp',
      to: user.phone,
      template,
      data,
    }));
  }

  if (prefs.sms && user.phone) {
    jobs.push(deliver({
      channel: 'sms',
      to: user.phone,
      template,
      data,
    }));
  }

  if (prefs.push) {
    jobs.push(deliver({
      channel: 'push',
      to: user.id,
      template,
      data,
    }));
  }

  await Promise.all(jobs);
}

export const sendOtp = (channel, to, code) =>
  deliver({
    channel,
    to,
    template: 'otp',
    data: { code },
  });

export const sendPasswordLink = (email, purpose, link) =>
  deliver({
    channel: 'email',
    to: email,
    template: `password_${purpose}`,
    data: { link },
  });
