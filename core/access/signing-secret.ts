export const MIN_SIGNING_SECRET_LENGTH = 32;

let refusalLogged = false;

/**
 * `SIGNING_SECRET`, or undefined when it is not set or too short, which closes
 * all that it signs. Whoever has one cookie can try keys against it without
 * asking the server, so a short key would let them make their own.
 */
export function usableSigningSecret(secret: string | undefined): string | undefined {
  if (!secret) return undefined;
  if (secret.length >= MIN_SIGNING_SECRET_LENGTH) return secret;
  if (!refusalLogged) {
    refusalLogged = true;
    console.error(`SIGNING_SECRET is shorter than ${MIN_SIGNING_SECRET_LENGTH} characters and is not used: password-protected assets and the GCS token endpoint answer 503`);
  }
  return undefined;
}
