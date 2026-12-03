import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import * as crypto from 'node:crypto';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { DiscordGateway } from '../gateway/discord.gateway';
import type { GuildQueue } from '../queue/guild-queue.model';

export interface NowPlayingUpNext {
  title: string;
  artist: string;
  thumbnail: string | null;
}

export interface NowPlayingPayload {
  guildId: string;
  guildName: string | null;
  voiceChannel: string | null;
  isPlaying: boolean;
  isPaused: boolean;
  title: string | null;
  artist: string | null;
  duration: number;
  elapsed: number;
  startedAt: number | null;
  thumbnail: string | null;
  requester: string | null;
  uri: string | null;
  source: string | null;
  sourceName: string | null;
  queueLength: number;
  upNext: NowPlayingUpNext | null;
  updatedAt: number;
}

const NOW_PLAYING_KEY_PREFIX = 'discord:now-playing:';
const OVERLAY_TOKEN_KEY_PREFIX = 'discord:overlay-token:';
const OVERLAY_TOKEN_HASH_KEY_PREFIX = 'discord:overlay-token-hash:';
const NOW_PLAYING_TTL_SECONDS = 3600; // 1 hora

function hashOverlayToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Evita exponer correos electrónicos completos (ej. admin@sistema.com) en el
 * overlay público de OBS, conservando únicamente el alias antes del '@'.
 */
function sanitizeRequesterName(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    const beforeAt = trimmed.split('@')[0]?.trim();
    return beforeAt || null;
  }
  return trimmed;
}

@Injectable()
export class NowPlayingCacheService {
  private readonly logger = new Logger(NowPlayingCacheService.name);
  private readonly memoryStateCache = new Map<string, NowPlayingPayload>();
  private readonly memoryTokenCache = new Map<string, string>();
  private readonly memoryTokenHashCache = new Map<string, string>();

  constructor(
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
    @Optional() private readonly discordGateway?: DiscordGateway,
  ) {}

  private resolveGuildMeta(
    guildId: string,
    voiceChannelId?: string | null,
  ): { guildName: string | null; voiceChannel: string | null } {
    try {
      const client = this.discordGateway?.getClient?.();
      const guild = client?.guilds?.cache?.get(guildId);
      const guildName = guild?.name ?? null;
      const voiceChannel =
        voiceChannelId && guild?.channels?.cache
          ? (guild.channels.cache.get(voiceChannelId)?.name ?? null)
          : null;
      return { guildName, voiceChannel };
    } catch {
      return { guildName: null, voiceChannel: null };
    }
  }

  /**
   * Construye el payload enriquecido con `startedAt`, `guildName`, `voiceChannel`,
   * `source`, `queueLength` y `upNext` a partir del estado actual de la cola.
   */
  buildPayload(
    guildId: string,
    queue?: GuildQueue | null,
    positionMs?: number,
  ): NowPlayingPayload {
    const now = Date.now();
    const { guildName, voiceChannel } = this.resolveGuildMeta(
      guildId,
      queue?.voiceChannelId,
    );

    const track = queue?.currentTrack ?? null;
    if (!queue || !track) {
      return {
        guildId,
        guildName,
        voiceChannel,
        isPlaying: false,
        isPaused: false,
        title: null,
        artist: null,
        duration: 0,
        elapsed: 0,
        startedAt: null,
        thumbnail: null,
        requester: null,
        uri: null,
        source: null,
        sourceName: null,
        queueLength: queue?.tracks.length ?? 0,
        upNext: null,
        updatedAt: now,
      };
    }

    const duration = track.info.length || 0;
    const rawElapsed =
      typeof positionMs === 'number'
        ? positionMs
        : queue.lastPlaybackPosition || 0;
    const elapsed =
      duration > 0
        ? Math.max(0, Math.min(rawElapsed, duration))
        : Math.max(0, rawElapsed);
    const isPaused = Boolean(queue.isPaused);
    const isPlaying = !isPaused;
    // startedAt permite al cliente calcular `Date.now() - startedAt` localmente sin consultar cada segundo
    const startedAt = isPlaying ? now - elapsed : null;

    const nextItem = queue.tracks[0];
    const upNext: NowPlayingUpNext | null = nextItem
      ? {
          title: nextItem.info.title || 'Sin título',
          artist: nextItem.info.author || 'Desconocido',
          thumbnail: nextItem.info.artworkUrl || null,
        }
      : null;

    const source = track.info.sourceName || null;

    return {
      guildId,
      guildName,
      voiceChannel,
      isPlaying,
      isPaused,
      title: track.info.title || 'Sin título',
      artist: track.info.author || 'Desconocido',
      duration,
      elapsed,
      startedAt,
      thumbnail: track.info.artworkUrl || null,
      requester: sanitizeRequesterName(track.requester?.username),
      uri: track.info.uri || null,
      source,
      sourceName: source,
      queueLength: queue.tracks.length,
      upNext,
      updatedAt: now,
    };
  }

  /**
   * Persiste el estado enriquecido de `now-playing` en Redis (con fallback en memoria).
   */
  async syncGuildState(
    guildId: string,
    queue?: GuildQueue | null,
    positionMs?: number,
  ): Promise<NowPlayingPayload> {
    const payload = this.buildPayload(guildId, queue, positionMs);
    this.memoryStateCache.set(guildId, payload);

    if (this.redis) {
      try {
        await this.redis.set(
          `${NOW_PLAYING_KEY_PREFIX}${guildId}`,
          JSON.stringify(payload),
          'EX',
          NOW_PLAYING_TTL_SECONDS,
        );
      } catch (err: unknown) {
        this.logger.warn(
          `[NowPlayingCache] No se pudo guardar en Redis para guild [${guildId}]: ${(err as Error).message}`,
        );
      }
    }

    return payload;
  }

  /**
   * Lee el estado de `now-playing` directamente desde Redis (o memoria local)
   * recalculando `elapsed` en O(1) a partir de `startedAt` sin consultar Lavalink/Discord.
   */
  async getCachedState(guildId: string): Promise<NowPlayingPayload | null> {
    let cached: NowPlayingPayload | null = null;

    if (this.redis) {
      try {
        const raw = await this.redis.get(`${NOW_PLAYING_KEY_PREFIX}${guildId}`);
        if (raw) {
          cached = JSON.parse(raw) as NowPlayingPayload;
        }
      } catch (err: unknown) {
        this.logger.warn(
          `[NowPlayingCache] Error leyendo Redis para guild [${guildId}]: ${(err as Error).message}`,
        );
      }
    }

    if (!cached) {
      cached = this.memoryStateCache.get(guildId) ?? null;
    }

    if (!cached) return null;

    // Recalcular elapsed en vivo desde startedAt si está reproduciendo
    const safeRequester = sanitizeRequesterName(cached.requester);
    if (cached.isPlaying && !cached.isPaused && cached.startedAt) {
      const liveElapsed = Math.max(0, Date.now() - cached.startedAt);
      return {
        ...cached,
        requester: safeRequester,
        elapsed:
          cached.duration > 0
            ? Math.min(liveElapsed, cached.duration)
            : liveElapsed,
      };
    }

    return {
      ...cached,
      requester: safeRequester,
    };
  }

  // ============================================================================
  // Gestión de Tokens/API Keys de Solo Lectura Revocables por guildId (OBS)
  // ============================================================================

  private generateSecureToken(): string {
    return `np_${crypto.randomBytes(24).toString('base64url')}`;
  }

  async getOrCreateOverlayToken(guildId: string): Promise<string> {
    const redisKey = `${OVERLAY_TOKEN_KEY_PREFIX}${guildId}`;

    if (this.redis) {
      try {
        const existing = await this.redis.get(redisKey);
        if (existing) {
          this.memoryTokenCache.set(guildId, existing);
          return existing;
        }
      } catch (err: unknown) {
        this.logger.warn(
          `[NowPlayingCache] Error leyendo overlay token de Redis: ${(err as Error).message}`,
        );
      }
    }

    const memExisting = this.memoryTokenCache.get(guildId);
    if (memExisting) return memExisting;

    return this.rotateOverlayToken(guildId);
  }

  /**
   * Genera un nuevo token de solo lectura, guarda su hash SHA-256 en Redis
   * e invalida inmediatamente cualquier token anterior.
   */
  async rotateOverlayToken(guildId: string): Promise<string> {
    const newToken = this.generateSecureToken();
    const tokenHash = hashOverlayToken(newToken);
    const redisKey = `${OVERLAY_TOKEN_KEY_PREFIX}${guildId}`;
    const redisHashKey = `${OVERLAY_TOKEN_HASH_KEY_PREFIX}${guildId}`;

    this.memoryTokenCache.set(guildId, newToken);
    this.memoryTokenHashCache.set(guildId, tokenHash);

    if (this.redis) {
      try {
        await this.redis.set(redisHashKey, tokenHash);
        await this.redis.set(redisKey, newToken);
      } catch (err: unknown) {
        this.logger.warn(
          `[NowPlayingCache] No se pudo persistir overlay token en Redis: ${(err as Error).message}`,
        );
      }
    }

    this.logger.log(
      `[NowPlayingCache] Token de solo lectura para overlay generado/rotado en guild [${guildId}]`,
    );
    return newToken;
  }

  /**
   * Revoca el token actual sin emitir uno nuevo (bloquea todos los overlays previos).
   */
  async revokeOverlayToken(guildId: string): Promise<void> {
    const redisKey = `${OVERLAY_TOKEN_KEY_PREFIX}${guildId}`;
    const redisHashKey = `${OVERLAY_TOKEN_HASH_KEY_PREFIX}${guildId}`;
    this.memoryTokenCache.delete(guildId);
    this.memoryTokenHashCache.delete(guildId);

    if (this.redis) {
      try {
        await this.redis.del(redisHashKey, redisKey);
      } catch {
        // Ignorar fallo de Redis
      }
    }
  }

  /**
   * Valida en tiempo constante el hash SHA-256 de `candidateToken` contra el hash
   * activo almacenado en Redis para ese `guildId` exacto (sin requerir sesión JWT).
   */
  async verifyOverlayToken(
    guildId: string,
    candidateToken: string | undefined,
  ): Promise<boolean> {
    if (!candidateToken || typeof candidateToken !== 'string') return false;
    const trimmed = candidateToken.trim();
    if (!trimmed) return false;

    const candidateHash = hashOverlayToken(trimmed);
    let storedHash: string | null = null;

    if (this.redis) {
      try {
        storedHash = await this.redis.get(
          `${OVERLAY_TOKEN_HASH_KEY_PREFIX}${guildId}`,
        );
        // Retrocompatibilidad transparente si existía un token legacy sin hash en Redis
        if (!storedHash) {
          const legacyToken = await this.redis.get(
            `${OVERLAY_TOKEN_KEY_PREFIX}${guildId}`,
          );
          if (legacyToken) {
            storedHash = hashOverlayToken(legacyToken);
            await this.redis
              .set(`${OVERLAY_TOKEN_HASH_KEY_PREFIX}${guildId}`, storedHash)
              .catch(() => undefined);
          }
        }
      } catch {
        // Fallback a memoria
      }
    }

    if (!storedHash) {
      storedHash = this.memoryTokenHashCache.get(guildId) ?? null;
      if (!storedHash) {
        const memLegacy = this.memoryTokenCache.get(guildId);
        if (memLegacy) {
          storedHash = hashOverlayToken(memLegacy);
          this.memoryTokenHashCache.set(guildId, storedHash);
        }
      }
    }

    if (!storedHash) return false;

    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(storedHash, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}
