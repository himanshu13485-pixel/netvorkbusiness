import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { Can, Ctx, GetCtx, pageQuery, skipTake, zod } from '../../core/http';
import { Db } from '../../core/prisma';
import { Queues } from '../../core/queue';
import { Audit, Storage } from '../../core/services';
import { Graph, GraphError } from './graph';
import { TemplateInput, templateDto, templateParams, toComponents } from './template-util';

@Injectable()
export class TemplateSync {
  constructor(private db: Db, private graph: Graph, readonly queues: Queues) {}
  /** Pulls the account's templates from WhatsApp, including ones made in WhatsApp Manager. */
  async run(accountId: string) {
    const a = await this.db.waAccount.findUniqueOrThrow({ where: { id: accountId } });
    if (a.driver === 'sandbox') return this.db.template.count({ where: { accountId } });
    const remote = await this.graph.for(a).listTemplates(a.wabaId);
    for (const t of remote) {
      const data = { metaId: String(t.id), status: t.status, category: t.category, components: t.components, quality: t.quality_score?.score, rejectionReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null, parameterFormat: String(t.parameter_format ?? 'POSITIONAL').toUpperCase() };
      await this.db.template.upsert({ where: { accountId_name_language: { accountId, name: t.name, language: t.language } }, create: { ...data, tenantId: a.tenantId, accountId, name: t.name, language: t.language }, update: data });
    }
    await this.db.template.updateMany({ where: { accountId, metaId: { not: null, notIn: remote.map((t) => String(t.id)) } }, data: { status: 'DELETED' } });
    return remote.length;
  }
}

@Controller('templates')
export class TemplatesController {
  constructor(private db: Db, private graph: Graph, private audit: Audit, private storage: Storage) {}

  @Can('templates.view') @Get()
  async list(@GetCtx() c: Ctx, @Query(zod(pageQuery.extend({ status: z.string().optional(), category: z.string().optional(), accountId: z.string().optional() }))) q: any) {
    const where: Prisma.TemplateWhereInput = { status: q.status || { not: 'DELETED' }, category: q.category || undefined, accountId: q.accountId || undefined, name: q.q ? { contains: q.q, mode: 'insensitive' } : undefined };
    const [rows, total] = await Promise.all([c.db.template.findMany({ where, orderBy: { updatedAt: 'desc' }, ...skipTake(q) }), c.db.template.count({ where })]);
    return { total, rows: rows.map((t) => ({ ...t, params: templateParams(t), headerUrl: t.headerMediaId ? this.storage.url(t.headerMediaId) : null })) };
  }
  @Can('templates.view') @Get(':id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) {
    const t = await c.db.template.findUnique({ where: { id } });
    if (!t) throw new NotFoundException('Template not found');
    return { ...t, params: templateParams(t), headerUrl: t.headerMediaId ? this.storage.url(t.headerMediaId) : null };
  }

  private async submit(c: Ctx, b: TemplateInput, existing?: { id: string; metaId: string | null; name: string; language: string }) {
    const a = await c.db.waAccount.findUnique({ where: { id: b.accountId } });
    if (!a || a.status === 'DISCONNECTED') throw new BadRequestException('Connect a WhatsApp account first');
    const d = this.graph.for(a);
    try {
      let handle: string | undefined;
      if (b.header?.mediaId && b.header.format !== 'TEXT') {
        const f = await c.db.mediaFile.findUnique({ where: { id: b.header.mediaId } });
        if (!f) throw new BadRequestException('Header file not found');
        const ok = { IMAGE: /^image\/(jpeg|png)$/, VIDEO: /^video\/mp4$/, DOCUMENT: /^application\/pdf$/ }[b.header.format];
        if (!ok.test(f.mime)) throw new BadRequestException(`Use a ${b.header.format === 'IMAGE' ? 'JPG or PNG image' : b.header.format === 'VIDEO' ? 'MP4 video' : 'PDF'} for this header`);
        handle = await d.uploadSample(await this.storage.read(f.path), f.mime, f.name ?? 'sample');
      }
      const { components, parameterFormat } = toComponents(b, handle);
      const data = { category: b.category, components: components as unknown as Prisma.InputJsonValue, parameterFormat, headerMediaId: b.header?.mediaId ?? null, rejectionReason: null };
      if (existing?.metaId) {
        await d.editTemplate(existing.metaId, { category: b.category, components, parameter_format: parameterFormat.toLowerCase() });
        return c.db.template.update({ where: { id: existing.id }, data: { ...data, status: 'PENDING' } });
      }
      if (await c.db.template.findFirst({ where: { accountId: a.id, name: b.name, language: b.language, status: { not: 'DELETED' } } })) throw new BadRequestException('A template with this name and language already exists');
      const r = await d.createTemplate(a.wabaId, { name: b.name, language: b.language, category: b.category, parameter_format: parameterFormat.toLowerCase(), components });
      return await this.db.template.upsert({
        where: { accountId_name_language: { accountId: a.id, name: b.name, language: b.language } },
        create: { ...data, tenantId: c.tenantId, accountId: a.id, name: b.name, language: b.language, metaId: String(r.id), status: r.status ?? 'PENDING', category: r.category ?? b.category },
        update: { ...data, metaId: String(r.id), status: r.status ?? 'PENDING', category: r.category ?? b.category },
      });
    } catch (e) { if (e instanceof GraphError) throw new BadRequestException(`WhatsApp: ${e.details ?? e.message}`); throw e; }
  }
  @Can('templates.manage') @Post()
  async create(@GetCtx() c: Ctx, @Body(zod(templateDto)) b: TemplateInput) { const t = await this.submit(c, b); await this.audit.log(c, 'template.submitted', 'Template', t.id, { name: b.name }); return t; }
  @Can('templates.manage') @HttpCode(200) @Post(':id')
  async edit(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(templateDto)) b: TemplateInput) {
    const t = await c.db.template.findUnique({ where: { id } });
    if (!t) throw new NotFoundException('Template not found');
    if (!['APPROVED', 'REJECTED', 'PAUSED'].includes(t.status)) throw new BadRequestException('Only approved, rejected or paused templates can be edited');
    const r = await this.submit(c, { ...b, accountId: t.accountId, name: t.name, language: t.language }, t);
    await this.audit.log(c, 'template.edited', 'Template', id, { name: t.name }); return r;
  }
  @Can('templates.manage') @Delete(':id')
  async remove(@GetCtx() c: Ctx, @Param('id') id: string) {
    const t = await c.db.template.findUnique({ where: { id }, include: { account: true } });
    if (!t) throw new NotFoundException('Template not found');
    if (await c.db.campaign.count({ where: { templateId: id, status: { in: ['RUNNING', 'SCHEDULED', 'PAUSED'] } } })) throw new BadRequestException('A scheduled or running campaign uses this template');
    try { if (t.metaId && t.account.status !== 'DISCONNECTED') await this.graph.for(t.account).deleteTemplate(t.account.wabaId, t.name, t.metaId); }
    catch (e) { if (e instanceof GraphError) throw new BadRequestException(`WhatsApp: ${e.details ?? e.message}`); throw e; }
    await c.db.template.update({ where: { id }, data: { status: 'DELETED' } });
    await this.audit.log(c, 'template.deleted', 'Template', id, { name: t.name }); return { ok: true };
  }
}
