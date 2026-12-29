import { Global, Module } from '@nestjs/common';
import { Entitlements } from './entitlements';
import { Db } from './prisma';
import { Queues } from './queue';
import { Realtime } from './realtime';
import { Audit, Mailer, Settings, Storage } from './services';

const all = [Db, Queues, Entitlements, Realtime, Audit, Mailer, Settings, Storage];
@Global()
@Module({ providers: all, exports: all })
export class CoreModule {}
