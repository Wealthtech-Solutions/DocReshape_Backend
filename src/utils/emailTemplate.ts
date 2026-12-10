type EmailLink = { label: string; url: string };
type EmailContent = {
  subject: string;
  title: string;
  preview: string;
  paragraphs: string[];
  code?: { value: string; label: string; expiresIn: number };
  action?: EmailLink;
  preference?: EmailLink;
  note?: string;
  tone?: "danger";
};

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value: string) => value.replace(/[&<>"']/g, (character) => escapes[character]);
const paragraph = (value: string) => escape(value).replace(/\r\n?|\n/g, "<br>");

function safeLink(link?: EmailLink) {
  if (!link) return;
  try {
    const url = new URL(link.url);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return { ...link, url: url.href };
    }
  } catch {
    // The plain instructions still let the recipient use the app.
  }
}

export function emailAppUrl(path: string) {
  const base = process.env.FRONTEND_URL || "http://localhost:8080";
  return new URL(path, base).href;
}

export function docReshapeEmail(content: EmailContent) {
  const { subject, title, preview, paragraphs, code, note, tone } = content;
  const action = safeLink(content.action);
  const preference = safeLink(content.preference);
  const accent = tone === "danger" ? "#9e3441" : "#2544c7";
  const background = tone === "danger" ? "#fff3f2" : "#f1f4ff";
  const line = tone === "danger" ? "#efcdd0" : "#d7dffd";
  const linkText = (link: EmailLink) => `${link.label}: ${link.url}`;
  const text = [
    title, ...paragraphs, code && `Your DocReshape code is ${code.value}. It expires in ${code.expiresIn} minutes.`,
    action && linkText(action), note, preference && linkText(preference), "DocReshape",
  ].filter(Boolean).join("\n\n");

  const codeBlock = code ? `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px;">
      <tr><td align="center" bgcolor="${background}" style="background:${background};border:1px solid ${line};border-radius:12px;padding:21px 12px 19px;">
        <p style="margin:0;color:${accent};font-size:12px;line-height:18px;font-weight:bold;letter-spacing:1px;">${escape(code.label)}</p>
        <p class="email-code" style="margin:7px 0 5px;color:#17203a;font-family:Consolas,'Courier New',monospace;font-size:38px;line-height:48px;letter-spacing:8px;font-weight:bold;">${escape(code.value)}</p>
        <p style="margin:0;color:#4d5b76;font-size:13px;line-height:20px;">Expires in ${code.expiresIn} minutes.</p>
      </td></tr>
    </table>` : "";
  const button = action ? `
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:4px 0 24px;">
      <tr><td bgcolor="${accent}" style="background:${accent};border-radius:7px;mso-padding-alt:13px 19px;">
        <a href="${escape(action.url)}" style="display:inline-block;padding:13px 19px;mso-padding-alt:0;color:#fff;font-size:15px;line-height:20px;font-weight:bold;text-decoration:none;">${escape(action.label)}</a>
      </td></tr>
    </table>` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(subject)}</title>
  <style>
    @media only screen and (max-width: 480px) {
      .email-wrap { padding: 16px 10px !important; }
      .email-inset { padding-left: 20px !important; padding-right: 20px !important; }
      .email-title { font-size: 26px !important; line-height: 31px !important; }
      .email-code { font-size: 34px !important; letter-spacing: 6px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#edf1fa;font-family:Arial,Helvetica,sans-serif;color:#17203a;">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;">${escape(preview)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#edf1fa">
    <tr><td class="email-wrap" align="center" style="padding:38px 14px;">
      <!--[if mso]><table role="presentation" width="560" align="center"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="max-width:560px;background:#fff;border:1px solid #dae2f1;border-radius:15px;">
        <tr><td class="email-inset" bgcolor="#192746" style="background:#192746;padding:20px 36px;border-bottom:4px solid ${accent};border-radius:14px 14px 0 0;">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0">
            <tr>
              <td width="34" height="34" align="center" bgcolor="#dfe7ff" style="background:#dfe7ff;border-radius:8px;font-size:20px;line-height:34px;font-weight:bold;color:#2544c7;"><span aria-hidden="true">&#8644;</span></td>
              <td style="padding-left:10px;font-size:20px;line-height:24px;font-weight:bold;letter-spacing:-.6px;color:#fff;">DocReshape<span style="color:#ffaba1;">.</span></td>
            </tr>
          </table>
        </td></tr>
        <tr><td class="email-inset" style="padding:32px 36px 30px;overflow-wrap:anywhere;word-break:break-word;">
          <h1 class="email-title" style="margin:0 0 16px;color:#17203a;font-size:32px;line-height:38px;font-weight:bold;letter-spacing:-.8px;">${escape(title)}</h1>
          ${paragraphs.map((value) => `<p style="margin:0 0 16px;color:#43516d;font-size:16px;line-height:25px;">${paragraph(value)}</p>`).join("")}
          ${codeBlock}
          ${button}
          ${note ? `<p style="margin:0;padding-top:14px;border-top:1px solid #e1e6f0;color:#51607b;font-size:13px;line-height:20px;">${paragraph(note)}</p>` : ""}
        </td></tr>
        <tr><td class="email-inset" bgcolor="#f7f9fd" style="background:#f7f9fd;padding:15px 36px;border-top:1px solid #e1e6f0;border-radius:0 0 14px 14px;color:#51607b;font-size:12px;line-height:19px;">
          <span style="font-weight:bold;">DocReshape</span>
          ${preference ? `<br><a href="${escape(preference.url)}" style="color:#2544c7;text-decoration:underline;">${escape(preference.label)}</a>` : ""}
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}
