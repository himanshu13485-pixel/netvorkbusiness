import {
  ArgumentsHost, BadRequestException, CanActivate, Catch, createParamDecorator, ExceptionFilter, ExecutionContext, ForbiddenException,
  HttpException, Injectable, Logger, PipeTransform, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MessageBilling, Prisma, Tenant } from '@prisma/client';
import type { Request, Response } from 'express';
import * as jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config';
import { Entitlements } from './entitlements';
import { UnsafeUrlError } from './net';
import { ALL_PLATFORM, Feature, PlatformPermission, TenantPermission } from './permissions';
import { Db, TenantDb } from './prisma';
import { Queues } from './queue';

export interface Ctx {
  userId: string; userName: string; email: string; sessionId: string; ip: string;
  impersonatorId: string | null;
  platformRole: string | null;
  platformPermissions: Set<string>;
  tenantId: string; tenant: Tenant; permissions: Set<string>;
  db: TenantDb; messageBilling: MessageBilling;
}
export interface AccessClaims { sub: string; sid: string }

export const Public = () => SetMetadata('public', true);
/** Any signed-in user; no company needed. */
export const SignedIn = () => SetMetadata('signedIn', true);
export const Can = (...p: TenantPermission[]) => SetMetadata('can', p);
export const Platform = (p: PlatformPermission | 'SUPER') => SetMetadata('platform', p);
export const Needs = (f: Feature) => SetMetadata('feature', f);
/** Writes stay available when the subscription has lapsed (billing, support). */
export const AllowExpired = () => SetMetadata('allowExpired', true);
export const RateLimit = (limit: number, windowSec: number) => SetMetadata('rate', { limit, windowSec });
export const GetCtx = createParamDecorator((_: unknown, c: ExecutionContext): Ctx => c.switchToHttp().getRequest().ctx);

class ZodPipe implements PipeTransform {
  constructor(private schema: z.ZodType) {}
  transform(value: unknown) {
    const r = this.schema.safeParse(value ?? {});
    if (r.success) return r.data;
    const i = r.error.issues[0];
    throw new BadRequestException({ message: `${i.path.join('.') || 'body'}: ${i.message}`, issues: r.error.issues });
  }
}
export const zod = (schema: z.ZodType) => new ZodPipe(schema);

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(200).default(''),
});
export const skipTake = (p: { page: number; size: number }) => ({ skip: (p.page - 1) * p.size, take: p.size });

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private ref: Reflector, private db: Db, private queues: Queues, private ent: Entitlements) {}

  async canActivate(ec: ExecutionContext) {
    if (ec.getType() !== 'http') return true;
    const get = <T>(k: string) => this.ref.getAllAndOverride<T>(k, [ec.getHandler(), ec.getClass()]);
    const req = ec.switchToHttp().getRequest<Request & { ctx?: Partial<Ctx> }>();
    const ip = req.ip ?? '';

    const rate = get<{ limit: number; windowSec: number }>('rate');
    if (rate && !(await this.queues.allow(`${ec.getClass().name}.${ec.getHandler().name}:${ip}`, config.NODE_ENV === 'test' ? 10_000 : rate.limit, rate.windowSec)))
      throw new HttpException('Too many attempts. Please wait and try again.', 429);
    if (get('public')) return true;

    const raw = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    let claims: AccessClaims;
    try { claims = jwt.verify(raw, config.JWT_SECRET, { algorithms: ['HS256'], audience: 'access' }) as unknown as AccessClaims; }
    catch { throw new UnauthorizedException('Please sign in again'); }

    // Read the session on every request so revoking access takes effect immediately.
    const s = await this.db.session.findUnique({ where: { id: claims.sid }, include: { user: true } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || s.userId !== claims.sub || !s.user.isActive) throw new UnauthorizedException('Please sign in again');
    if (!(await this.queues.allow(`user:${s.userId}`, 900, 60))) throw new HttpException('Too many requests', 429);

    const ctx: Partial<Ctx> = {
      userId: s.userId, userName: s.user.name, email: s.user.email, sessionId: s.id, ip, impersonatorId: s.impersonatorId,
      platformRole: s.user.platformRole,
      platformPermissions: new Set(s.user.platformRole === 'SUPER_ADMIN' ? ALL_PLATFORM : s.user.platformRole ? s.user.platformPermissions : []),
      permissions: new Set(),
    };
    req.ctx = ctx;

    const platform = get<string>('platform');
    if (platform) {
      if (s.impersonatorId) throw new ForbiddenException('Leave the company view first');
      const ok = platform === 'SUPER' ? ctx.platformRole === 'SUPER_ADMIN' : ctx.platformPermissions!.has(platform);
      if (!ok) throw new ForbiddenException('You do not have access to this area');
      return true;
    }

    if (s.activeTenantId) {
      const m = await this.db.membership.findUnique({
        where: { tenantId_userId: { tenantId: s.activeTenantId, userId: s.userId } }, include: { role: true, tenant: true },
      });
      if (m?.isActive && m.tenant.status !== 'CLOSED')
        Object.assign(ctx, { tenantId: m.tenantId, tenant: m.tenant, permissions: new Set(m.role.permissions), db: this.db.scoped(m.tenantId), messageBilling: m.tenant.messageBilling });
    }
    if (get('signedIn')) return true;
    if (!ctx.tenant) throw new ForbiddenException({ message: 'Select a company first', code: 'NO_COMPANY' });

    const allowExpired = get('allowExpired');
    if (ctx.tenant.status === 'SUSPENDED' && !allowExpired)
      throw new ForbiddenException({ message: 'This company account is suspended. Contact support.', code: 'SUSPENDED' });
    const can = get<string[]>('can') ?? [];
    if (!can.every((p) => ctx.permissions!.has(p))) throw new ForbiddenException('Your role does not allow this');
    if (req.method !== 'GET' && !allowExpired) await this.ent.assertActive(ctx.tenantId!);
    const feature = get<Feature>('feature');
    if (feature && req.method !== 'GET') await this.ent.assertFeature(ctx.tenantId!, feature);
    return true;
  }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private log = new Logger('HTTP');
  catch(e: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (e instanceof HttpException) {
      const b = e.getResponse();
      const body = typeof b === 'string' ? { message: b } : (b as object);
      return void res.status(e.getStatus()).json({ statusCode: e.getStatus(), ...body });
    }
    if (e instanceof UnsafeUrlError) return void res.status(400).json({ statusCode: 400, message: e.message });
    if (e?.name === 'MulterError') return void res.status(400).json({ statusCode: 400, message: e.code === 'LIMIT_FILE_SIZE' ? 'File is too large' : e.message });
    if (e instanceof Prisma.PrismaClientKnownRequestError) {
      if (e.code === 'P2002') return void res.status(409).json({ statusCode: 409, message: 'That already exists' });
      if (e.code === 'P2025') return void res.status(404).json({ statusCode: 404, message: 'Not found' });
      if (e.code === 'P2003') return void res.status(409).json({ statusCode: 409, message: 'This is still in use' });
    }
    if (e?.type === 'entity.too.large') return void res.status(413).json({ statusCode: 413, message: 'Request is too large' });
    if (e?.type === 'entity.parse.failed') return void res.status(400).json({ statusCode: 400, message: 'Invalid JSON' });
    this.log.error(e?.stack ?? e);
    res.status(500).json({ statusCode: 500, message: 'Something went wrong on our side' });
  }
}
