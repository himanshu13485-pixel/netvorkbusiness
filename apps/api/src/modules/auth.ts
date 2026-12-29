import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import * as jwt from 'jsonwebtoken';
import * as QRCode from 'qrcode';
import { AuthTokenType, User } from '@prisma/client';
import { z } from 'zod';
import { config } from '../core/config';
import { decrypt, encrypt, hashPassword, newTotpSecret, sha256, token, verifyPassword, verifyTotp } from '../core/crypto';
import { Entitlements } from '../core/entitlements';
import { AllowExpired, Ctx, GetCtx, Public, RateLimit, SignedIn, zod } from '../core/http';
import { FEATURES, LIMITS, PLATFORM_PERMISSIONS, TENANT_PERMISSIONS } from '../core/permissions';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Audit, Mailer, Settings } from '../core/services';
import { DAY, Tenants } from './tenants';

const SESSION_DAYS = 30;
const COOKIE = 'nvb_rt';
export const email = z.email().max(200).transform((e) => e.toLowerCase());
export const password = z.string().min(10, 'Use at least 10 characters').max(200);
const signupDto = z.object({ name: z.string().trim().min(1).max(100), company: z.string().trim().min(2).max(120), email, password, phone: z.string().trim().max(30).optional(), planKey: z.string().optional(), timezone: z.string().max(60).optional() });

@Injectable()
export class AuthService {
  // Compared when the email is unknown, so response time does not reveal which accounts exist.
  private dummy = hashPassword(token());
  constructor(private db: Db, private queues: Queues, private mailer: Mailer) {}

  access(userId: string, sid: string) { return jwt.sign({ sid }, config.JWT_SECRET, { subject: userId, audience: 'access', expiresIn: '15m' }); }

  async open(user: User, req: Request, res: Response) {
    const refresh = token();
    const m = await this.db.membership.findFirst({ where: { userId: user.id, isActive: true, tenant: { status: { not: 'CLOSED' } } }, orderBy: { createdAt: 'asc' } });
    const s = await this.db.session.create({
      data: { userId: user.id, activeTenantId: m?.tenantId, tokenHash: sha256(refresh), ip: req.ip, userAgent: req.headers['user-agent']?.slice(0, 300), expiresAt: new Date(Date.now() + SESSION_DAYS * DAY) },
    });
    await this.db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    this.cookie(res, refresh);
    return { accessToken: this.access(user.id, s.id) };
  }
  cookie(res: Response, value: string | null) {
    const base = { httpOnly: true, secure: config.isProd, sameSite: 'lax' as const, path: '/api/auth' };
    if (value) res.cookie(COOKIE, value, { ...base, maxAge: SESSION_DAYS * DAY }); else res.clearCookie(COOKIE, base);
  }

  async check(mail: string, pw: string) {
    if (!(await this.queues.allow(`login:${sha256(mail)}`, 10, 900))) throw new BadRequestException('Too many attempts for this account. Try again in 15 minutes.');
    const user = await this.db.user.findUnique({ where: { email: mail } });
    const ok = await verifyPassword(pw, user?.passwordHash ?? (await this.dummy));
    if (!user || !ok || !user.isActive) throw new UnauthorizedException('Email or password is incorrect');
    await this.queues.forget(`login:${sha256(mail)}`, 900); // only wrong passwords count
    return user;
  }

  async refresh(raw: string | undefined, res: Response) {
    if (!raw) throw new UnauthorizedException('Not signed in');
    const hash = sha256(raw);
    const s = await this.db.session.findFirst({ where: { OR: [{ tokenHash: hash }, { previousHash: hash }] }, include: { user: true } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || !s.user.isActive) { this.cookie(res, null); throw new UnauthorizedException('Not signed in'); }
    if (s.previousHash === hash) {
      // Two tabs may refresh together. Beyond that short overlap, an old token means it was copied.
      if (Date.now() - +(s.rotatedAt ?? 0) > 30_000) {
        await this.db.session.update({ where: { id: s.id }, data: { revokedAt: new Date() } });
        this.cookie(res, null);
        throw new UnauthorizedException('Not signed in');
      }
    } else {
      const next = token();
      const won = await this.db.session.updateMany({ where: { id: s.id, tokenHash: hash }, data: { tokenHash: sha256(next), previousHash: hash, rotatedAt: new Date(), lastUsedAt: new Date() } });
      if (won.count) this.cookie(res, next);
    }
    return { accessToken: this.access(s.userId, s.id) };
  }

  async issue(userId: string, type: AuthTokenType, hours: number) {
    const raw = token();
    await this.db.authToken.create({ data: { userId, type, tokenHash: sha256(raw), expiresAt: new Date(Date.now() + hours * 3_600_000) } });
    return raw;
  }
  async consume(raw: string, type: AuthTokenType) {
    const t = await this.db.authToken.findUnique({ where: { tokenHash: sha256(raw) } });
    const won = t && t.type === type && (await this.db.authToken.updateMany({ where: { id: t.id, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } })).count;
    if (!won) throw new BadRequestException('This link is invalid or has expired');
    return t!.userId;
  }
  async sendVerification(u: { id: string; email: string; name: string }) {
    const t = await this.issue(u.id, 'VERIFY_EMAIL', 48);
    await this.mailer.send(u.email, 'Confirm your email', [`Hi ${u.name},`, 'Confirm this address to secure your Netvork Business account.'], { text: 'Confirm email', url: `${config.WEB_URL}/verify-email?token=${t}` });
  }
  async passwordLink(userId: string, hours: number) { return `${config.WEB_URL}/reset-password?token=${await this.issue(userId, 'RESET_PASSWORD', hours)}`; }
}

@Controller('auth')
export class AuthController {
  constructor(private db: Db, private auth: AuthService, private tenants: Tenants, private settings: Settings, private mailer: Mailer, private audit: Audit, private queues: Queues, private ent: Entitlements) {}

  @Public() @RateLimit(10, 3600) @Post('signup')
  async signup(@Body(zod(signupDto)) b: z.infer<typeof signupDto>, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const s = await this.settings.get();
    if (!s.signupsEnabled) throw new ForbiddenException('New sign-ups are closed. Please contact us.');
    if (await this.db.user.findUnique({ where: { email: b.email } })) throw new BadRequestException('An account with this email already exists. Sign in instead.');
    const passwordHash = await hashPassword(b.password);
    const user = await this.db.$transaction(async (tx) => {
      const u = await tx.user.create({ data: { email: b.email, name: b.name, phone: b.phone, passwordHash } });
      await this.tenants.provision({ name: b.company, ownerId: u.id, planKey: b.planKey, timezone: b.timezone }, tx);
      return u;
    });
    await this.auth.sendVerification(user);
    if (s.requireEmailVerification) return { verifyEmail: true };
    return this.auth.open(user, req, res);
  }

  @Public() @RateLimit(30, 300) @HttpCode(200) @Post('login')
  async login(@Body(zod(z.object({ email, password: z.string().max(200) }))) b: any, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth.check(b.email, b.password);
    if (!user.emailVerifiedAt && !user.platformRole && (await this.settings.get()).requireEmailVerification) {
      await this.auth.sendVerification(user);
      throw new ForbiddenException('Confirm your email first. We just sent you a new link.');
    }
    if (user.totpEnabled) return { twoFactor: true, ticket: jwt.sign({}, config.JWT_SECRET, { subject: user.id, audience: '2fa', expiresIn: '5m' }) };
    await this.audit.log({ userId: user.id, ip: req.ip }, 'auth.login');
    return this.auth.open(user, req, res);
  }

  @Public() @RateLimit(30, 300) @HttpCode(200) @Post('2fa')
  async second(@Body(zod(z.object({ ticket: z.string(), code: z.string().trim().max(20) }))) b: any, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    let sub: string;
    try { sub = (jwt.verify(b.ticket, config.JWT_SECRET, { algorithms: ['HS256'], audience: '2fa' }) as jwt.JwtPayload).sub!; } catch { throw new UnauthorizedException('Please sign in again'); }
    if (!(await this.queues.allow(`2fa:${sub}`, 8, 900))) throw new BadRequestException('Too many attempts. Try again in 15 minutes.');
    const user = await this.db.user.findUniqueOrThrow({ where: { id: sub } });
    if (!user.isActive || !(await this.checkCode(user, b.code))) throw new UnauthorizedException('That code is not correct');
    await this.audit.log({ userId: user.id, ip: req.ip }, 'auth.login', undefined, undefined, { twoFactor: true });
    return this.auth.open(user, req, res);
  }
  private async checkCode(user: User, code: string) {
    if (/^\d{6}$/.test(code)) {
      const step = verifyTotp(decrypt(user.totpSecretEnc!), code);
      return step !== null && (await this.queues.lock(`totp:${user.id}:${step}`, 120_000)); // each code works once
    }
    const h = sha256(code.toLowerCase());
    if (!user.recoveryCodes.includes(h)) return false;
    return (await this.db.user.updateMany({ where: { id: user.id, recoveryCodes: { has: h } }, data: { recoveryCodes: user.recoveryCodes.filter((c) => c !== h) } })).count === 1;
  }

  @Public() @HttpCode(200) @Post('refresh')
  refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) { return this.auth.refresh(req.cookies?.[COOKIE], res); }

  @Public() @HttpCode(200) @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const raw = req.cookies?.[COOKIE];
    if (raw) await this.db.session.updateMany({ where: { tokenHash: sha256(raw) }, data: { revokedAt: new Date() } });
    this.auth.cookie(res, null);
    return { ok: true };
  }

  @Public() @RateLimit(5, 900) @HttpCode(200) @Post('forgot')
  async forgot(@Body(zod(z.object({ email }))) b: any) {
    const u = await this.db.user.findUnique({ where: { email: b.email } });
    if (u?.isActive) await this.mailer.send(u.email, 'Reset your password', [`Hi ${u.name},`, 'Use this link within one hour to choose a new password. If you did not ask for it, ignore this email.'], { text: 'Choose a new password', url: await this.auth.passwordLink(u.id, 1) });
    return { ok: true }; // same answer either way
  }
  @Public() @RateLimit(20, 900) @HttpCode(200) @Post('reset')
  async reset(@Body(zod(z.object({ token: z.string(), password }))) b: any) {
    const passwordHash = await hashPassword(b.password);
    const userId = await this.auth.consume(b.token, 'RESET_PASSWORD');
    await this.db.$transaction([
      this.db.user.update({ where: { id: userId }, data: { passwordHash, emailVerifiedAt: new Date() } }),
      this.db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await this.audit.log({ userId }, 'auth.password_reset');
    return { ok: true };
  }
  @Public() @RateLimit(20, 900) @HttpCode(200) @Post('verify-email')
  async verify(@Body(zod(z.object({ token: z.string() }))) b: any) {
    await this.db.user.update({ where: { id: await this.auth.consume(b.token, 'VERIFY_EMAIL') }, data: { emailVerifiedAt: new Date() } });
    return { ok: true };
  }
  @SignedIn() @RateLimit(5, 900) @Post('resend-verification')
  async resend(@GetCtx() c: Ctx) { await this.auth.sendVerification({ id: c.userId, email: c.email, name: c.userName }); return { ok: true }; }

  // ── invitations ──
  private async invite(raw: string) {
    const i = await this.db.invitation.findUnique({ where: { tokenHash: sha256(raw) } });
    if (!i || i.acceptedAt || i.expiresAt < new Date()) throw new BadRequestException('This invitation is invalid or has expired');
    return i;
  }
  @Public() @RateLimit(30, 900) @Get('invitation')
  async invitation(@Query('token') t: string) {
    const i = await this.invite(t ?? '');
    const [tenant, user] = await Promise.all([this.db.tenant.findUniqueOrThrow({ where: { id: i.tenantId } }), this.db.user.findUnique({ where: { email: i.email } })]);
    return { email: i.email, company: tenant.name, hasAccount: !!user };
  }
  @Public() @RateLimit(20, 900) @HttpCode(200) @Post('accept-invitation')
  async accept(@Body(zod(z.object({ token: z.string(), name: z.string().trim().max(100).optional(), password: z.string().max(200) }))) b: any, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const i = await this.invite(b.token);
    let user = await this.db.user.findUnique({ where: { email: i.email } });
    if (user) {
      await this.auth.check(i.email, b.password); // existing account: prove ownership
      if (user.totpEnabled) throw new BadRequestException('This account uses two-factor sign-in. Sign in first, then open this link again.');
    } else {
      const pw = password.safeParse(b.password);
      if (!pw.success || !b.name) throw new BadRequestException(!b.name ? 'Enter your name' : 'Use at least 10 characters');
      user = await this.db.user.create({ data: { email: i.email, name: b.name, passwordHash: await hashPassword(b.password), emailVerifiedAt: new Date() } });
    }
    await this.join(i.id, i.tenantId, i.roleId, user.id);
    const out = await this.auth.open(user, req, res);
    const claims = jwt.decode(out.accessToken) as any;
    await this.db.session.update({ where: { id: claims.sid }, data: { activeTenantId: i.tenantId } });
    return out;
  }
  @SignedIn() @HttpCode(200) @Post('join')
  async joinSignedIn(@GetCtx() c: Ctx, @Body(zod(z.object({ token: z.string() }))) b: any) {
    const i = await this.invite(b.token);
    if (i.email !== c.email) throw new ForbiddenException(`This invitation is for ${i.email}`);
    await this.join(i.id, i.tenantId, i.roleId, c.userId);
    await this.db.session.update({ where: { id: c.sessionId }, data: { activeTenantId: i.tenantId } });
    return { ok: true };
  }
  private async join(id: string, tenantId: string, roleId: string, userId: string) {
    await this.db.$transaction(async (tx) => {
      const won = await tx.invitation.updateMany({ where: { id, acceptedAt: null }, data: { acceptedAt: new Date() } });
      if (!won.count) throw new BadRequestException('This invitation was already used');
      await tx.membership.upsert({ where: { tenantId_userId: { tenantId, userId } }, create: { tenantId, userId, roleId }, update: { roleId, isActive: true } });
    });
    await this.audit.log({ userId }, 'team.joined', 'User', userId, undefined, tenantId);
  }

  // ── signed-in profile ──
  @SignedIn() @Get('me')
  async me(@GetCtx() c: Ctx) {
    const [user, companies, ent] = await Promise.all([
      this.db.user.findUniqueOrThrow({ where: { id: c.userId } }),
      this.db.membership.findMany({ where: { userId: c.userId, isActive: true, tenant: { status: { not: 'CLOSED' } } }, include: { tenant: true, role: true } }),
      c.tenantId ? this.ent.get(c.tenantId) : null,
    ]);
    const mine = companies.find((m) => m.tenantId === c.tenantId);
    return {
      user: { id: user.id, name: user.name, email: user.email, phone: user.phone, emailVerified: !!user.emailVerifiedAt, twoFactor: user.totpEnabled },
      platform: c.impersonatorId || !c.platformRole ? null : { role: c.platformRole, permissions: [...c.platformPermissions] },
      impersonating: !!c.impersonatorId,
      companies: companies.map((m) => ({ id: m.tenantId, name: m.tenant.name, role: m.role.name })),
      company: mine ? {
        id: mine.tenantId, name: mine.tenant.name, status: mine.tenant.status, timezone: mine.tenant.timezone, currency: mine.tenant.currency, messageBilling: mine.tenant.messageBilling,
        role: mine.role.name, permissions: mine.role.permissions, available: mine.isAvailable,
        plan: ent?.subscription?.plan.name, subscription: ent?.subscription?.status, periodEnd: ent?.subscription?.currentPeriodEnd, active: ent?.active, features: [...(ent?.features ?? [])],
      } : null,
    };
  }
  @SignedIn() @Post('profile')
  async profile(@GetCtx() c: Ctx, @Body(zod(z.object({ name: z.string().trim().min(1).max(100), phone: z.string().trim().max(30).nullish() }))) b: any) {
    await this.db.user.update({ where: { id: c.userId }, data: { name: b.name, phone: b.phone } }); return { ok: true };
  }
  @SignedIn() @Post('availability') @AllowExpired()
  async availability(@GetCtx() c: Ctx, @Body(zod(z.object({ available: z.boolean() }))) b: any) {
    await this.db.membership.updateMany({ where: { userId: c.userId, tenantId: c.tenantId }, data: { isAvailable: b.available } }); return { ok: true };
  }
  @SignedIn() @Post('switch')
  async switch(@GetCtx() c: Ctx, @Body(zod(z.object({ companyId: z.string() }))) b: any) {
    if (c.impersonatorId) throw new ForbiddenException('Leave the company view first');
    const m = await this.db.membership.findUnique({ where: { tenantId_userId: { tenantId: b.companyId, userId: c.userId } } });
    if (!m?.isActive) throw new NotFoundException('Company not found');
    await this.db.session.update({ where: { id: c.sessionId }, data: { activeTenantId: b.companyId } }); return { ok: true };
  }
  @SignedIn() @Post('change-password')
  async change(@GetCtx() c: Ctx, @Body(zod(z.object({ current: z.string().max(200), password }))) b: any) {
    if (c.impersonatorId) throw new ForbiddenException('Not available while viewing as a customer');
    await this.auth.check(c.email, b.current);
    await this.db.user.update({ where: { id: c.userId }, data: { passwordHash: await hashPassword(b.password) } });
    await this.db.session.updateMany({ where: { userId: c.userId, id: { not: c.sessionId }, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(c, 'auth.password_changed'); return { ok: true };
  }
  @SignedIn() @Post('2fa/setup')
  async setup2fa(@GetCtx() c: Ctx) {
    if (c.impersonatorId) throw new ForbiddenException('Not available while viewing as a customer');
    const u = await this.db.user.findUniqueOrThrow({ where: { id: c.userId } });
    if (u.totpEnabled) throw new BadRequestException('Two-factor sign-in is already on');
    const secret = newTotpSecret();
    await this.db.user.update({ where: { id: c.userId }, data: { totpSecretEnc: encrypt(secret) } });
    const uri = `otpauth://totp/${encodeURIComponent(`Netvork Business:${c.email}`)}?secret=${secret}&issuer=${encodeURIComponent('Netvork Business')}`;
    return { secret, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
  }
  @SignedIn() @Post('2fa/enable')
  async enable2fa(@GetCtx() c: Ctx, @Body(zod(z.object({ code: z.string().regex(/^\d{6}$/) }))) b: any) {
    const u = await this.db.user.findUniqueOrThrow({ where: { id: c.userId } });
    if (c.impersonatorId || u.totpEnabled || !u.totpSecretEnc || verifyTotp(decrypt(u.totpSecretEnc), b.code) === null) throw new BadRequestException('That code is not correct');
    const codes = Array.from({ length: 8 }, () => token(6).toLowerCase());
    await this.db.user.update({ where: { id: u.id }, data: { totpEnabled: true, recoveryCodes: codes.map(sha256) } });
    await this.audit.log(c, 'auth.2fa_enabled'); return { recoveryCodes: codes };
  }
  @SignedIn() @Post('2fa/disable')
  async disable2fa(@GetCtx() c: Ctx, @Body(zod(z.object({ password: z.string().max(200) }))) b: any) {
    if (c.impersonatorId) throw new ForbiddenException('Not available while viewing as a customer');
    await this.auth.check(c.email, b.password);
    await this.db.user.update({ where: { id: c.userId }, data: { totpEnabled: false, totpSecretEnc: null, recoveryCodes: [] } });
    await this.audit.log(c, 'auth.2fa_disabled'); return { ok: true };
  }
  @SignedIn() @Get('sessions')
  async sessions(@GetCtx() c: Ctx) {
    const rows = await this.db.session.findMany({ where: { userId: c.userId, revokedAt: null, impersonatorId: null, expiresAt: { gt: new Date() } }, orderBy: { lastUsedAt: 'desc' } });
    return rows.map((s) => ({ id: s.id, ip: s.ip, userAgent: s.userAgent, lastUsedAt: s.lastUsedAt, current: s.id === c.sessionId }));
  }
  @SignedIn() @Delete('sessions/:id')
  async revoke(@GetCtx() c: Ctx, @Param('id') id: string) {
    await this.db.session.updateMany({ where: { id, userId: c.userId }, data: { revokedAt: new Date() } }); return { ok: true };
  }
  @Public() @Get('catalog')
  async catalog() {
    const [plans, s] = await Promise.all([this.db.plan.findMany({ where: { isActive: true, isPublic: true }, orderBy: { sortOrder: 'asc' } }), this.settings.get()]);
    return { plans, limits: LIMITS, features: FEATURES, permissions: TENANT_PERMISSIONS, platformPermissions: PLATFORM_PERMISSIONS, signupsEnabled: s.signupsEnabled, supportEmail: s.supportEmail, gstPercent: s.gstPercent };
  }
}
