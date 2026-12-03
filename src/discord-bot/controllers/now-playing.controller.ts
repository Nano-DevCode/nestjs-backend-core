import {
  Controller,
  Get,
  Param,
  Query,
  Req,
  UseGuards,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import type { Request } from 'express';
import * as crypto from 'node:crypto';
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
import { DiscordPlaybackService } from '../audio/discord-playback.service';
import { DiscordGuildService } from '../persistence/discord-guild.service';
import {
  createReadOnlyOverlayToken,
  verifyReadOnlyOverlayToken,
} from '../overlay/overlay-token.util';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    roles?: string[];
  };
}

export interface NowPlayingResponseDto {
  guildId: string;
  isPlaying: boolean;
  isPaused: boolean;
  title: string | null;
  artist: string | null;
  duration: number;
  elapsed: number;
  thumbnail: string | null;
  requester: string | null;
  uri: string | null;
  sourceName: string | null;
}

@ApiTags('Now Playing & OBS Overlay')
@Controller('now-playing')
export class NowPlayingController {
  constructor(
    private readonly playbackService: DiscordPlaybackService,
    private readonly guildService: DiscordGuildService,
  ) {}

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
  @ApiBearerAuth('bearer-jwt')
  @ApiOperation({
    summary:
      'Genera un token firmado de SOLO LECTURA para incrustar el widget Now Playing en OBS Studio sin exponer el JWT',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  @ApiResponse({
    status: 200,
    description: 'Token de solo lectura y URL lista para OBS Browser Source',
  })
  getOverlayToken(@Param('guildId') guildId: string) {
    const overlayToken = createReadOnlyOverlayToken(guildId);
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
      overlayToken,
      overlayUrl: `${frontendBase}/overlay/now-playing/${encodeURIComponent(guildId)}?token=${encodeURIComponent(overlayToken)}`,
      apiUrl: `${frontendBase}/api/now-playing/${encodeURIComponent(guildId)}?token=${encodeURIComponent(overlayToken)}`,
    };
  }

  @Get(':guildId')
  @Public()
  @ApiOperation({
    summary:
      'Consulta la canción en reproducción actual del servidor (acepta JWT de sesión o token de solo lectura para OBS)',
  })
  @ApiParam({ name: 'guildId', description: 'ID del servidor de Discord' })
  @ApiQuery({
    name: 'token',
    required: false,
    description:
      'Token firmado de solo lectura generado por /overlay-token (opcional si se envía JWT)',
  })
  @ApiResponse({
    status: 200,
    description: 'Estado limpio de la canción en reproducción',
  })
  async getNowPlaying(
    @Param('guildId') guildId: string,
    @Query('token') queryToken: string | undefined,
    @Req() req: AuthenticatedRequest,
  ): Promise<NowPlayingResponseDto> {
    const headerOverlayToken = req.headers?.['x-overlay-token'];
    const overlayToken =
      queryToken ||
      (typeof headerOverlayToken === 'string' ? headerOverlayToken : undefined);

    // 1. Verificar si llega un token de solo lectura válido para este guildId exacto
    const verifiedOverlay = verifyReadOnlyOverlayToken(overlayToken, guildId);

    if (!verifiedOverlay) {
      // 2. Caso contrario, exigir JWT válido + verificación de pertenencia al servidor (multi-usuario)
      const jwtUser = this.extractVerifiedJwtUser(req);
      if (!jwtUser) {
        throw new UnauthorizedException(
          'Se requiere autenticación JWT o un token válido de overlay de solo lectura.',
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

    const queue = this.playbackService.getQueuePayload(guildId);
    const track = queue.currentTrack;

    if (!track) {
      return {
        guildId,
        isPlaying: false,
        isPaused: false,
        title: null,
        artist: null,
        duration: 0,
        elapsed: 0,
        thumbnail: null,
        requester: null,
        uri: null,
        sourceName: null,
      };
    }

    const duration = track.info.length || 0;
    const elapsed = Math.min(queue.position || 0, duration || queue.position || 0);

    return {
      guildId,
      isPlaying: !queue.isPaused,
      isPaused: Boolean(queue.isPaused),
      title: track.info.title || 'Sin título',
      artist: track.info.author || 'Desconocido',
      duration,
      elapsed,
      thumbnail: track.info.artworkUrl || null,
      requester: track.requester?.username || null,
      uri: track.info.uri || null,
      sourceName: track.info.sourceName || null,
    };
  }
}
