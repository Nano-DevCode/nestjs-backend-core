import {
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import type { Request } from 'express';
import * as crypto from 'node:crypto';
import { Throttle } from '@nestjs/throttler';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
} from '../../common/scalar/scalar.decorators';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { Public } from '../../auth/decorators/auth.decorator';
import { GuildAccessGuard } from '../guards/guild-access.guard';
import { QueueManagerService } from '../queue/queue-manager.service';
import { LavalinkService } from '../audio/lavalink.service';
import { DiscordGuildService } from '../persistence/discord-guild.service';
import {
  NowPlayingCacheService,
  type NowPlayingPayload,
} from '../overlay/now-playing-cache.service';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    roles?: string[];
  };
}

@ApiTags('Now Playing & OBS Overlay')
@Controller('now-playing')
export class NowPlayingController {
  constructor(
    private readonly queueManager: QueueManagerService,
    private readonly lavalinkService: LavalinkService,
    private readonly guildService: DiscordGuildService,
    private readonly nowPlayingCache: NowPlayingCacheService,
  ) {}

  private buildOverlayLinks(guildId: string, overlayToken: string) {
    const firstFrontendOrigin = (process.env.FRONTEND_URL || '')
      .split(',')
      .map((u) => u.trim())
      .find(Boolean);
    const frontendBase = (
      firstFrontendOrigin ||
      process.env.APP_URL ||
      'https://sistema.nano-service.com'
    ).replace(/\/$/, '');

    return {
      guildId,
      scope: 'now-playing:read',
      revocable: true,
      overlayToken,
      overlayUrl: `${frontendBase}/overlay/now-playing/${encodeURIComponent(guildId)}?token=${encodeURIComponent(overlayToken)}&transparent=true`,
      apiUrl: `${frontendBase}/api/now-playing/${encodeURIComponent(guildId)}?token=${encodeURIComponent(overlayToken)}`,
    };
  }

  private extractVerifiedJwtUser(
    req: AuthenticatedRequest,
  ): { id: string; roles: string[] } | null {
    if (req.user?.id) {
      return { id: req.user.id, roles: req.user.roles || [] };
    }

    const authHeader = req.headers?.authorization;
    const cookies = req.cookies as Record<string, string> | undefined;
    const rawToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : cookies?.['access_token'];

    if (!rawToken) return null;

    const parts = rawToken.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    const secret =
      process.env.JWT_SECRET ||
      (process.env.NODE_ENV === 'production' ? '' : 'super_secret_jwt_key');
    if (!secret) return null;

    try {
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`${headerB64}.${payloadB64}`)
        .digest('base64url');

      const sigBuf = Buffer.from(signatureB64);
      const expBuf = Buffer.from(expectedSig);
      if (
        sigBuf.length !== expBuf.length ||
        !crypto.timingSafeEqual(sigBuf, expBuf)
      ) {
        return null;
      }

      const payload = JSON.parse(
        Buffer.from(payloadB64, 'base64url').toString('utf8'),
      ) as { sub?: string; roles?: string[]; exp?: number };

      if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) {
        return null;
      }
      if (!payload.sub) return null;

      return {
        id: payload.sub,
        roles: Array.isArray(payload.roles) ? payload.roles : [],
      };
    } catch {
      return null;
    }
  }

  @Get(':guildId/overlay-token')
  @UseGuards(JwtAuthGuard, GuildAccessGuard)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiBearerAuth('bearer-jwt')
  @ApiOperation({
    summary:
      'Obtiene (o crea) el token/API Key de SOLO LECTURA revocable para OBS Studio sin exponer cookies ni JWT',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  @ApiResponse({
    status: 200,
    description: 'Token revocable de solo lectura y URL lista para OBS Studio',
  })
  async getOverlayToken(@Param('guildId') guildId: string) {
    const overlayToken =
      await this.nowPlayingCache.getOrCreateOverlayToken(guildId);
    return this.buildOverlayLinks(guildId, overlayToken);
  }

  @Post(':guildId/overlay-token/rotate')
  @UseGuards(JwtAuthGuard, GuildAccessGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiBearerAuth('bearer-jwt')
  @ApiOperation({
    summary:
      'Rota el token de overlay de solo lectura, revocando inmediatamente cualquier URL previa de OBS',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  @ApiResponse({
    status: 201,
    description: 'Nuevo token generado; el anterior ha sido revocado en Redis',
  })
  async rotateOverlayToken(@Param('guildId') guildId: string) {
    const newToken = await this.nowPlayingCache.rotateOverlayToken(guildId);
    return this.buildOverlayLinks(guildId, newToken);
  }

  @Delete(':guildId/overlay-token')
  @UseGuards(JwtAuthGuard, GuildAccessGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiBearerAuth('bearer-jwt')
  @ApiOperation({
    summary:
      'Revoca completamente el token de overlay de solo lectura de un servidor',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  async revokeOverlayToken(@Param('guildId') guildId: string) {
    await this.nowPlayingCache.revokeOverlayToken(guildId);
    return {
      guildId,
      revoked: true,
      message: 'Token de overlay revocado exitosamente en Redis.',
    };
  }

  @Get(':guildId')
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Consulta la canción en reproducción actual desde caché Redis (acepta JWT o token revocable de solo lectura)',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  @ApiQuery({
    name: 'token',
    required: false,
    description:
      'Token revocable de solo lectura generado por /overlay-token (opcional si se envía JWT)',
  })
  @ApiResponse({
    status: 200,
    description:
      'Estado enriquecido de la canción actual (con startedAt, guildName, voiceChannel, source, queueLength y upNext)',
  })
  async getNowPlaying(
    @Param('guildId') guildId: string,
    @Query('token') queryToken: string | undefined,
    @Req() req: AuthenticatedRequest,
  ): Promise<NowPlayingPayload> {
    const headerOverlayToken = req.headers?.['x-overlay-token'];
    const overlayToken =
      (typeof queryToken === 'string' && queryToken.trim()
        ? queryToken.trim()
        : undefined) ||
      (typeof headerOverlayToken === 'string' && headerOverlayToken.trim()
        ? headerOverlayToken.trim()
        : undefined);

    // Dos vías exclusivas de autorización:
    if (overlayToken) {
      // Vía A: Acceso público de solo lectura con token de overlay (?token=np_... o X-Overlay-Token)
      // Valida el hash SHA-256 en Redis para este guildId exacto sin exigir cookies ni req.user
      const isValidOverlay = await this.nowPlayingCache.verifyOverlayToken(
        guildId,
        overlayToken,
      );
      if (!isValidOverlay) {
        throw new UnauthorizedException(
          'Token de overlay inválido o revocado para este servidor.',
        );
      }
    } else {
      // Vía B: Sin token de overlay -> exige sesión JWT activa y permisos sobre este servidor
      const jwtUser = this.extractVerifiedJwtUser(req);
      if (!jwtUser) {
        throw new UnauthorizedException(
          'Se requiere sesión JWT activa o un parámetro ?token= válido de overlay.',
        );
      }

      const hasAccess = await this.guildService.hasGuildAccess(
        jwtUser.id,
        guildId,
        jwtUser.roles,
      );
      if (!hasAccess) {
        throw new ForbiddenException(
          'No tienes permiso sobre este servidor de Discord.',
        );
      }
    }

    // 3. Leer directamente de caché Redis para no saturar el bot / Lavalink
    const cached = await this.nowPlayingCache.getCachedState(guildId);
    if (cached) {
      return cached;
    }

    // 4. Cache miss: construir una vez desde memoria del bot y calentar Redis
    const queue = this.queueManager.getQueue(guildId);
    const player = this.lavalinkService.getPlayer(guildId);
    const position = player?.position ?? queue?.lastPlaybackPosition ?? 0;

    return this.nowPlayingCache.syncGuildState(guildId, queue, position);
  }
}
