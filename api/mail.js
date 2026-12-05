export function configuredMailer(env = process.env) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return undefined;
  return async ({ to, url }) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        subject: "Ali Baba Admin - Password reset",
        text: `Ali Baba Admin\n\nلتعيين كلمة مرور جديدة، افتح الرابط التالي خلال 20 دقيقة:\n${url}\n\nإذا لم تطلب هذا التغيير، تجاهل الرسالة. لا تشارك هذا الرابط مع أي شخص.`,
      }),
    });
    if (!response.ok) throw new Error("Password reset email delivery failed");
  };
}
