import * as crypto from 'node:crypto';

interface OverlayTokenPayload {
  g: string; // guildId
  s: 'np'; // scope: now-playing read-only
}

function getOverlaySigningKey(): Buffer {
  const baseSecret =
    process.env.OVERLAY_TOKEN_SECRET ||
    process.env.JWT_SECRET ||
    (process.env.NODE_ENV === 'production' ? '' : 'super_secret_jwt_key');

  if (!baseSecret) {
    throw new Error(
      'FATAL: JWT_SECRET o OVERLAY_TOKEN_SECRET no está configurado en producción.',
    );
  }

  // Derivar una sub-llave dedicada para que el token de overlay esté aislado de JWT_SECRET
  return crypto
    .createHmac('sha256', baseSecret)
    .update('antigravity:obs-now-playing-overlay:v1')
    .digest();
}

/**
 * Genera un token firmado HMAC-SHA256 de SOLO LECTURA exclusivo para mostrar
 * la canción actual (`now-playing`) de un único `guildId` en OBS / widgets públicos.
 * No contiene credenciales del usuario ni permite acciones de control.
 */
export function createReadOnlyOverlayToken(guildId: string): string {
  const payload: OverlayTokenPayload = { g: guildId, s: 'np' };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = crypto
    .createHmac('sha256', getOverlaySigningKey())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

/**
 * Verifica la firma en tiempo constante y valida que el token pertenezca al `guildId` exacto.
 */
export function verifyReadOnlyOverlayToken(
  token: string | undefined,
  expectedGuildId?: string,
): { guildId: string } | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;

  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', getOverlaySigningKey())
      .update(encoded)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (
      sigBuf.length !== expBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expBuf)
    ) {
      return null;
    }

    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as Partial<OverlayTokenPayload>;

    if (!parsed.g || parsed.s !== 'np') return null;
    if (expectedGuildId && parsed.g !== expectedGuildId) return null;

    return { guildId: parsed.g };
  } catch {
    return null;
  }
}
