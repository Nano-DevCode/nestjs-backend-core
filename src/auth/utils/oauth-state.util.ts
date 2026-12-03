import * as crypto from 'node:crypto';

export interface SignedOAuthStatePayload {
  redirectUri?: string;
  platform?: 'web' | 'mobile';
  exp: number;
  nonce: string;
}

const ALLOWED_MOBILE_PROTOCOLS = new Set(
  (process.env.MOBILE_OAUTH_SCHEMES || 'sistema:,myapp:,exp:')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => (s.endsWith(':') ? s : `${s}:`)),
);

function getOAuthStateSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_SECRET no está configurado en producción.');
  }
  return secret || 'super_secret_jwt_key';
}

export function isAllowedMobileRedirectUri(rawUri: string | undefined): boolean {
  if (!rawUri || typeof rawUri !== 'string') return false;
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('\\')) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_MOBILE_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveAllowedWebRedirectOrigin(
  candidateUrl: string | undefined,
  configuredOrigins: string[],
  isDev: boolean,
): string | null {
  if (!candidateUrl || typeof candidateUrl !== 'string') return null;
  try {
    const parsed = new URL(candidateUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const candidateOrigin = parsed.origin.toLowerCase();
    const isLocalhost =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';

    if (isLocalhost) {
      return isDev ? parsed.origin : null;
    }

    const normalizedAllowed = new Set<string>();
    for (const raw of configuredOrigins) {
      try {
        normalizedAllowed.add(new URL(raw).origin.toLowerCase());
      } catch {
        // Ignorar entradas malformadas
      }
    }

    return normalizedAllowed.has(candidateOrigin) ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function createSignedOAuthState(params: {
  redirectUri?: string;
  platform?: string;
}): string {
  const payload: SignedOAuthStatePayload = {
    redirectUri: params.redirectUri,
    platform: params.platform === 'mobile' ? 'mobile' : 'web',
    exp: Date.now() + 10 * 60 * 1000, // 10 minutos
    nonce: crypto.randomBytes(12).toString('base64url'),
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = crypto
    .createHmac('sha256', getOAuthStateSecret())
    .update(encoded)
    .digest('base64url');

  return `${encoded}.${sig}`;
}

export function verifySignedOAuthState(
  rawState: string | undefined,
): SignedOAuthStatePayload | null {
  if (!rawState || typeof rawState !== 'string') return null;
  const dotIdx = rawState.indexOf('.');
  if (dotIdx <= 0) return null;

  const encoded = rawState.slice(0, dotIdx);
  const sig = rawState.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getOAuthStateSecret())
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

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as SignedOAuthStatePayload;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
