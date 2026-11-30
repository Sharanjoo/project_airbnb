// The JWT secret signs every login token. The development default is written in the repository,
// so anyone who has read it could sign a token for any account, an admin included. A real
// secret goes in .env (which git ignores). Production refuses to start with the default.
const DEV_SECRET = 'change-me-dev-secret';

/**
 * Call once when a service starts. Returns 'ok', 'default' (development: loud warning), or throws in
 * production when the secret is missing or still the public default.
 */
function checkJwtSecret(service, logger, env = process.env) {
  const secret = env.JWT_SECRET || DEV_SECRET;
  if (secret !== DEV_SECRET) return 'ok';
  if (env.NODE_ENV === 'production') {
    throw new Error(`${service}: JWT_SECRET is not set or is the public development default. Set a long random value in .env.`);
  }
  logger.warn(`${service}: JWT_SECRET is the public development default. Anyone can sign a login token with it. Put a random value in .env (openssl rand -hex 32).`);
  return 'default';
}

module.exports = { checkJwtSecret, DEV_SECRET };
