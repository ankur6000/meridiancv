export async function sendTransactionalEmail(to: string, subject: string, html: string) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') throw new Error('Email delivery is not configured.');
    console.info(`[development email] ${to} — ${subject}\n${html.replace(/<[^>]+>/g, ' ')}`);
    return;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM ?? 'Meridian <onboarding@resend.dev>', to, subject, html }),
  });
  if (!response.ok) throw new Error('Email could not be sent. Please try again later.');
}
