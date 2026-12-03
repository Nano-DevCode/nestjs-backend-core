import { BadRequestException } from '@nestjs/common';
import * as dns from 'node:dns';
import * as net from 'node:net';

const BLOCKED_INTERNAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '[::1]',
  '::',
  '[::]',
  'metadata.google.internal',
  '169.254.169.254',
  'postgres',
  'postgres-db',
  'postgres-replica',
  'redis',
  'seaweedfs',
  'clamav',
  'lavalink',
  'api',
  'workers',
  'nginx',
]);

const PRIVATE_IP_PATTERNS = [
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, // 127.0.0.0/8 Loopback
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, // 10.0.0.0/8 Private
  /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/, // 172.16.0.0/12 Private
  /^192\.168\.\d{1,3}\.\d{1,3}$/, // 192.168.0.0/16 Private
  /^169\.254\.\d{1,3}\.\d{1,3}$/, // 169.254.0.0/16 Link-local / Cloud Metadata
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/, // 100.64.0.0/10 CGNAT
  /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, // 0.0.0.0/8
];

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1') return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (ip.startsWith('::ffff:')) {
    const mappedV4 = ip.slice(7);
    if (PRIVATE_IP_PATTERNS.some((regex) => regex.test(mappedV4))) {
      return true;
    }
  }

  // IPv6 Unique Local (fc00::/7) & Link-Local (fe80::/10)
  if (/^f[cd][0-9a-f]{0,2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip)) {
    return true;
  }

  return PRIVATE_IP_PATTERNS.some((regex) => regex.test(ip));
}

/**
 * Valida que la URL de un webhook sea externa y segura contra ataques SSRF
 * (Server-Side Request Forgery), bloqueando loopback, redes privadas RFC 1918,
 * IPv6 locales/mapeadas, metadatos cloud (169.254.169.254) y nombres de contenedores internos.
 */
export function assertSafeWebhookUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestException('La URL de destino del webhook no es válida');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException(
      'El protocolo del webhook debe ser exclusivamente http o https',
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    BLOCKED_INTERNAL_HOSTS.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    isPrivateOrReservedIp(hostname)
  ) {
    throw new BadRequestException(
      'URL de webhook rechazada por política anti-SSRF: no se permiten direcciones internas, loopback ni redes privadas',
    );
  }
}

/**
 * Resuelve además los registros DNS del host antes de despachar la petición HTTP
 * para mitigar ataques de DNS Rebinding hacia redes internas.
 */
export async function assertSafeWebhookUrlResolved(
  rawUrl: string,
): Promise<void> {
  assertSafeWebhookUrl(rawUrl);
  if (process.env.NODE_ENV === 'test') return;

  const parsed = new URL(rawUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) !== 0) return;

  try {
    const records = await dns.promises.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new BadRequestException(
          'Destino de webhook bloqueado por política anti-SSRF (DNS resuelve a red privada/interna)',
        );
      }
    }
  } catch (err) {
    if (err instanceof BadRequestException) throw err;
    throw new BadRequestException(
      'No se pudo resolver de forma segura el dominio del webhook saliente',
    );
  }
}

