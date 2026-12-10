import nodemailer from "nodemailer";

// Load environment config
const host = process.env.EMAIL_HOST;
const port = Number(process.env.EMAIL_PORT || 587);
const user = process.env.EMAIL_USER || "";
const pass = process.env.EMAIL_PASS || "";
const fromAddress = process.env.EMAIL_FROM || user || "no-reply@example.com";
const configuredFromName = process.env.MAIL_FROM_NAME?.trim();
const fromName = configuredFromName && !/^docconvert$/i.test(configuredFromName) ? configuredFromName : "DocReshape";
const from = { name: fromName, address: fromAddress };

export const emailAvailable = () => Boolean(host);

// Create transporter safely
const transporter = nodemailer.createTransport({
  host,
  port,
  secure: port === 465, // SSL only for 465
  connectionTimeout: 30_000,
  greetingTimeout: 30_000,
  socketTimeout: 60_000,
  ...(user && pass ? { auth: { user, pass } } : {}), // prevent auth: undefined
});

export interface SendEmailOptions {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}

export const sendEmail = async (options: SendEmailOptions): Promise<void> => {
  if (!host) {
    console.warn("EMAIL_HOST is not set; email sending is disabled.");
    return;
  }

  await transporter.sendMail({
    from,
    to: options.to,
    subject: options.subject,
    text: options.text,
    html: options.html,
  });
};

export default sendEmail;
