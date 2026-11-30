// Sending email. There is no mail server in this project, so an email is simulated the same
// way payment is: it is written to the MongoDB `outbox_emails` collection and logged, exactly
// as it would be handed to a mail provider. Swapping in a real provider only changes this file.
const { getMongo, logger } = require('@airbnb/common');

async function sendMail({ to, subject, text, kind }) {
  await (await getMongo()).collection('outbox_emails').insertOne({ to, subject, text, kind: kind || null, created_at: new Date().toISOString() });
  logger.info('email queued (simulated)', { kind: kind || null, subject });
}

module.exports = { sendMail };
