import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from "ioredis";
import type { Server as HttpServer } from 'node:http';
import * as jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { config } from './config';
import type { AccessClaims } from './http';
import { Db } from './prisma';
import { Queues } from './queue';

/** Live updates. Uses the Redis adapter so separate API and worker processes share events. */
@Injectable()
export class Realtime implements OnApplicationShutdown {
  private log = new Logger('Realtime');
  private io = new Server({ path: '/ws', cors: { origin: config.WEB_URL, credentials: true } });
  private pub: Redis;
  private sub: Redis;

  constructor(queues: Queues, private db: Db) {
    this.pub = queues.redis.duplicate();
    this.sub = queues.redis.duplicate();
    for (const c of [this.pub, this.sub]) c.on('error', (e) => this.log.error(e.message));
    this.io.adapter(createAdapter(this.pub, this.sub, { key: `${config.QUEUE_PREFIX}:io` }));
    this.io.use(async (socket, next) => {
      try {
        const c = jwt.verify(String(socket.handshake.auth?.token ?? ''), config.JWT_SECRET, { algorithms: ['HS256'], audience: 'access' }) as unknown as AccessClaims;
        const s = await this.db.session.findUnique({ where: { id: c.sid }, include: { user: true } });
        if (!s || s.revokedAt || !s.user.isActive || !s.activeTenantId) throw new Error('no session');
        const m = await this.db.membership.findUnique({ where: { tenantId_userId: { tenantId: s.activeTenantId, userId: s.userId } }, include: { role: true } });
        if (!m?.isActive) throw new Error('no membership');
        socket.join([`user:${s.userId}`, `tenant:${m.tenantId}`]);
        if (m.role.permissions.includes('inbox.view')) socket.join(`agents:${m.tenantId}`);
        if (m.role.permissions.includes('inbox.viewAll')) socket.join(`inbox:${m.tenantId}`);
        next();
      } catch { next(new Error('unauthorized')); }
    });
  }
  attach(http: HttpServer) { this.io.attach(http); }
  toTenant(tenantId: string, event: string, data: unknown) { this.io.to(`tenant:${tenantId}`).emit(event, data); }
  toUser(userId: string, event: string, data: unknown) { this.io.to(`user:${userId}`).emit(event, data); }
  /** Drops open connections so changed or removed access applies immediately. */
  kick(userId: string) { this.io.in(`user:${userId}`).disconnectSockets(true); }
  /** Conversation content only goes to people allowed to see that conversation. */
  toInbox(tenantId: string, assigneeId: string | null, event: string, data: unknown) {
    const rooms = assigneeId ? [`inbox:${tenantId}`, `user:${assigneeId}`] : [`agents:${tenantId}`];
    this.io.to(rooms).emit(event, data);
  }
  async notify(tenantId: string, n: { userId?: string; type: string; title: string; body?: string; link?: string }) {
    const row = await this.db.notification.create({ data: { tenantId, ...n } });
    if (n.userId) this.toUser(n.userId, 'notification', row); else this.toTenant(tenantId, 'notification', row);
  }
  async onApplicationShutdown() { this.io.disconnectSockets(true); this.pub.disconnect(); this.sub.disconnect(); }
}
