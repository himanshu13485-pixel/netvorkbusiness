import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { config } from '../core/config';
import { sha256, token } from '../core/crypto';
import { Entitlements } from '../core/entitlements';
import { AllowExpired, Can, Ctx, GetCtx, Needs, pageQuery, skipTake, zod } from '../core/http';
import { ALL_TENANT, TenantPermission } from '../core/permissions';
import { Db } from '../core/prisma';
import { Realtime } from '../core/realtime';
import { Audit, Mailer } from '../core/services';
import { email } from './auth';
import { DAY, tenantSettings } from './tenants';

const roleDto = z.object({ name: z.string().trim().min(2).max(50), permissions: z.array(z.enum(ALL_TENANT as [TenantPermission, ...TenantPermission[]])).min(1) });
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const words = z.array(z.string().trim().min(1).max(30).transform((s) => s.toUpperCase())).max(20);
const settingsDto = z.object({
  optOutKeywords: words.min(1, 'Keep at least one opt-out keyword'), optInKeywords: words, optOutReply: z.string().max(1000), optInReply: z.string().max(1000), requireOptIn: z.boolean(),
  autoAssign: z.enum(['OFF', 'ROUND_ROBIN']),
  welcome: z.object({ enabled: z.boolean(), text: z.string().max(4000) }), away: z.object({ enabled: z.boolean(), text: z.string().max(4000) }),
  hours: z.record(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']), z.tuple([time, time]).nullable()),
  ai: z.object({ enabled: z.boolean(), name: z.string().max(60), instructions: z.string().max(8000), handoffMessage: z.string().max(1000) }),
}).partial();
const companyDto = z.object({
  name: z.string().trim().min(2).max(120), industry: z.string().max(80).nullish(), website: z.string().max(200).nullish(),
  timezone: z.string().refine((t) => { try { new Intl.DateTimeFormat('en', { timeZone: t }); return true; } catch { return false; } }, 'Unknown time zone'),
  billingName: z.string().max(200).nullish(), billingEmail: z.union([z.email(), z.literal('')]).nullish(), billingAddress: z.string().max(500).nullish(), billingState: z.string().max(60).nullish(),
  gstin: z.union([z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'GSTIN format is not valid'), z.literal('')]).nullish(),
}).partial();

@Controller('company')
export class CompanyController {
  constructor(private db: Db, private ent: Entitlements, private audit: Audit, private mailer: Mailer, private rt: Realtime) {}

  @Get() @AllowExpired()
  async get(@GetCtx() c: Ctx) {
    const { adminNotes, markupPercent, ...t } = c.tenant;
    return { ...t, settings: tenantSettings(t.settings) };
  }
  @Patch() @AllowExpired()
  async update(@GetCtx() c: Ctx, @Body(zod(companyDto)) b: z.infer<typeof companyDto>) {
    // Billing staff may fix invoice details without full settings access.
    const billingOnly = Object.keys(b).every((k) => k.startsWith('billing') || k === 'gstin');
    if (!c.permissions.has('settings.manage') && !(billingOnly && c.permissions.has('billing.manage'))) throw new ForbiddenException('Your role does not allow this');
    await this.db.tenant.update({ where: { id: c.tenantId }, data: b });
    await this.audit.log(c, 'company.updated', 'Tenant', c.tenantId, { fields: Object.keys(b) }); return { ok: true };
  }
  @Can('settings.manage') @Patch('settings')
  async settings(@GetCtx() c: Ctx, @Body(zod(settingsDto)) b: z.infer<typeof settingsDto>) {
    if (b.ai?.enabled) await this.ent.assertFeature(c.tenantId, 'ai');
    const next = { ...tenantSettings(c.tenant.settings), ...b };
    await this.db.tenant.update({ where: { id: c.tenantId }, data: { settings: next as object } });
    await this.audit.log(c, 'company.settings', 'Tenant', c.tenantId, { fields: Object.keys(b) }); return next;
  }
  @Get('usage') @AllowExpired()
  async usage(@GetCtx() c: Ctx) {
    const [e, usage] = await Promise.all([this.ent.get(c.tenantId), this.ent.usage(c.tenantId)]);
    return { limits: e.limits, usage };
  }
  @Get('announcements') @AllowExpired()
  announcements() {
    const now = new Date();
    return this.db.announcement.findMany({ where: { startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, orderBy: { createdAt: 'desc' }, take: 3 });
  }

  // ── team ──
  @Get('members')
  async members(@GetCtx() c: Ctx) {
    const rows = await c.db.membership.findMany({ include: { user: true, role: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((m) => ({ id: m.id, userId: m.userId, name: m.user.name, email: c.permissions.has('team.manage') ? m.user.email : undefined, role: { id: m.roleId, name: m.role.name, key: m.role.key }, isActive: m.isActive, isAvailable: m.isAvailable, lastLoginAt: m.user.lastLoginAt, twoFactor: m.user.totpEnabled }));
  }
  /** Prevents giving anyone more access than you have yourself. */
  private async grantable(c: Ctx, roleId: string) {
    const role = await c.db.role.findUnique({ where: { id: roleId } });
    if (!role) throw new NotFoundException('Role not found');
    if (!role.permissions.every((p) => c.permissions.has(p))) throw new ForbiddenException('You cannot give a role with more access than your own');
    return role;
  }
  private async assertAnotherOwner(c: Ctx, membershipId: string) {
    const others = await c.db.membership.count({ where: { isActive: true, id: { not: membershipId }, role: { key: 'OWNER' } } });
    if (!others) throw new BadRequestException('The company needs at least one active owner');
  }
  @Can('team.manage') @Get('invitations')
  invitations(@GetCtx() c: Ctx) { return c.db.invitation.findMany({ where: { acceptedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, email: true, roleId: true, expiresAt: true } }); }
  @Can('team.manage') @Post('invitations')
  async invite(@GetCtx() c: Ctx, @Body(zod(z.object({ email, roleId: z.string() }))) b: any) {
    const role = await this.grantable(c, b.roleId);
    await this.ent.assertRoom(c.tenantId, 'users');
    if (await this.db.membership.findFirst({ where: { tenantId: c.tenantId, isActive: true, user: { email: b.email } } })) throw new BadRequestException('This person is already on your team');
    await c.db.invitation.deleteMany({ where: { email: b.email, acceptedAt: null } });
    const raw = token();
    const i = await this.db.invitation.create({ data: { tenantId: c.tenantId, email: b.email, roleId: role.id, tokenHash: sha256(raw), invitedById: c.userId, expiresAt: new Date(Date.now() + 7 * DAY) } });
    const url = `${config.WEB_URL}/invite?token=${raw}`;
    const emailed = await this.mailer.send(b.email, `Join ${c.tenant.name} on Netvork Business`, [`${c.userName} invited you to ${c.tenant.name} as ${role.name}.`, 'This link works for 7 days.'], { text: 'Accept invitation', url });
    await this.audit.log(c, 'team.invited', 'Invitation', i.id, { email: b.email, role: role.name });
    return { id: i.id, url, emailed };
  }
  @Can('team.manage') @Delete('invitations/:id')
  async uninvite(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.invitation.deleteMany({ where: { id } }); return { ok: true }; }
  @Can('team.manage') @Patch('members/:id')
  async member(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ roleId: z.string().optional(), isActive: z.boolean().optional() }))) b: any) {
    const m = await c.db.membership.findUnique({ where: { id }, include: { role: true } });
    if (!m) throw new NotFoundException('Member not found');
    if (m.userId === c.userId) throw new BadRequestException('Ask another admin to change your own access');
    if (m.role.key === 'OWNER' && !c.permissions.has('billing.manage')) throw new ForbiddenException('Only an owner can change an owner');
    if (b.roleId) await this.grantable(c, b.roleId);
    if (m.role.key === 'OWNER') await this.assertAnotherOwner(c, m.id);
    if (b.isActive && !m.isActive) await this.ent.assertRoom(c.tenantId, 'users');
    await c.db.membership.update({ where: { id }, data: { roleId: b.roleId, isActive: b.isActive } });
    if (b.isActive === false) await c.db.conversation.updateMany({ where: { assigneeId: m.userId, status: { not: 'RESOLVED' } }, data: { assigneeId: null } });
    this.rt.kick(m.userId);
    await this.audit.log(c, 'team.member_updated', 'Membership', id, b); return { ok: true };
  }
  @Get('roles')
  roles(@GetCtx() c: Ctx) { return c.db.role.findMany({ orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }], include: { _count: { select: { memberships: true } } } }); }
  @Can('team.manage') @Needs('roles') @Post('roles')
  async addRole(@GetCtx() c: Ctx, @Body(zod(roleDto)) b: z.infer<typeof roleDto>) {
    if (!b.permissions.every((p) => c.permissions.has(p))) throw new ForbiddenException('You cannot give a role with more access than your own');
    const r = await this.db.role.create({ data: { ...b, tenantId: c.tenantId } });
    await this.audit.log(c, 'role.created', 'Role', r.id, b); return r;
  }
  @Can('team.manage') @Needs('roles') @Patch('roles/:id')
  async editRole(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(roleDto)) b: z.infer<typeof roleDto>) {
    const r = await this.grantable(c, id);
    if (r.isSystem) throw new BadRequestException('Built-in roles cannot be changed. Create a custom role instead.');
    if (!b.permissions.every((p) => c.permissions.has(p))) throw new ForbiddenException('You cannot give a role with more access than your own');
    await c.db.role.update({ where: { id }, data: b });
    await this.audit.log(c, 'role.updated', 'Role', id, b); return { ok: true };
  }
  @Can('team.manage') @Delete('roles/:id')
  async deleteRole(@GetCtx() c: Ctx, @Param('id') id: string) {
    const r = await c.db.role.findUnique({ where: { id }, include: { _count: { select: { memberships: true } } } });
    if (!r) throw new NotFoundException('Role not found');
    if (r.isSystem) throw new BadRequestException('Built-in roles cannot be deleted');
    if (r._count.memberships) throw new BadRequestException('Move its members to another role first');
    await c.db.invitation.deleteMany({ where: { roleId: id } });
    await c.db.role.delete({ where: { id } });
    await this.audit.log(c, 'role.deleted', 'Role', id); return { ok: true };
  }

  @Can('settings.manage') @Get('audit')
  async auditLog(@GetCtx() c: Ctx, @Query(zod(pageQuery)) p: z.infer<typeof pageQuery>) {
    const [rows, total] = await Promise.all([c.db.auditLog.findMany({ orderBy: { createdAt: 'desc' }, ...skipTake(p) }), c.db.auditLog.count()]);
    const users = await this.db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.actorId).filter(Boolean) as string[])] } }, select: { id: true, name: true } });
    // Staff access is always visible to the company it touched.
    return { total, rows: rows.map((r) => ({ id: r.id, action: r.action, entity: r.entity, meta: r.meta, createdAt: r.createdAt, actor: r.impersonatorId ? 'Netvork support' : users.find((u) => u.id === r.actorId)?.name ?? 'System' })) };
  }
}
