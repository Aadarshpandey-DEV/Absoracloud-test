export async function sendEmail({ to, subject, text, html }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`Email not sent in local development (recipient: ${to}, subject: ${subject})`);
      return;
    }
    throw new Error('BREVO_API_KEY is not configured');
  }
  const sender = { name: process.env.BREVO_SENDER_NAME, email: process.env.BREVO_SENDER_EMAIL };
  if (!sender.email) throw new Error('BREVO_SENDER_EMAIL is not configured');
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sender, to: [{ email: to }], subject, htmlContent: html, textContent: text })
  });
  if (!response.ok) throw new Error(`Brevo email request failed (${response.status})`);
}
