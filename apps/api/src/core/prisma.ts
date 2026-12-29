import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

const tenantModels = new Set(
  Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === 'tenantId')).map((m) => m.name),
);

/**
 * Returns a client locked to one company. Every read and write on a model that has
 * `tenantId` gets the filter injected here, so a forgotten `where` cannot leak or
 * modify another company's rows. Ids received from clients must still be looked up
 * through this client before being stored as a relation.
 */
function tenantClient(base: PrismaClient, tenantId: string) {
  return base.$extends({
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          if (!tenantModels.has(model)) return query(args);
          const a = { ...(args as any) };
          if (operation === 'create') a.data = { ...a.data, tenantId };
          else if (operation === 'createMany' || operation === 'createManyAndReturn')
            a.data = ([] as any[]).concat(a.data).map((d) => ({ ...d, tenantId }));
          else {
            a.where = { ...a.where, tenantId };
            if (operation === 'upsert') a.create = { ...a.create, tenantId };
            if (a.data && 'tenantId' in a.data) a.data = { ...a.data, tenantId };
          }
          return query(a);
        },
      },
    },
  });
}
export type TenantDb = ReturnType<typeof tenantClient>;

@Injectable()
export class Db extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  onModuleInit() { return this.$connect(); }
  onModuleDestroy() { return this.$disconnect(); }
  scoped(tenantId: string): TenantDb {
    if (!tenantId) throw new Error('tenantId is required');
    return tenantClient(this as unknown as PrismaClient, tenantId);
  }
}
