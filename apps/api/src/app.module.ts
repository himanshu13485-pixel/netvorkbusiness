import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { CoreModule } from './core/core.module';
import { AuthGuard, ErrorFilter, Public } from './core/http';
import { Db } from './core/prisma';
import { Queues } from './core/queue';
import { AdminController } from './modules/admin';
import { Ai, AiController } from './modules/ai';
import { AnalyticsController, SupportController } from './modules/analytics';
import { AuthController, AuthService } from './modules/auth';
import { Billing, BillingController, PaymentWebhooks } from './modules/billing';
import { Campaigns, CampaignsController } from './modules/campaigns';
import { CompanyController } from './modules/company';
import { Contacts, ContactsController } from './modules/contacts';
import { Cron } from './modules/cron';
import { ApiKeyGuard, DeveloperController, LinkRedirect, LinksController, PublicApi, StoreEvents, StoreHooks } from './modules/developer';
import { Events } from './modules/events';
import { Flows, FlowsController } from './modules/flows';
import { InboxController, MediaController } from './modules/inbox';
import { Tenants } from './modules/tenants';
import { Wallets } from './modules/wallet';
import { ChannelsController } from './modules/whatsapp/channels';
import { CreditLine } from './modules/whatsapp/credit';
import { Graph } from './modules/whatsapp/graph';
import { Inbound, WhatsappWebhook } from './modules/whatsapp/inbound';
import { Messaging } from './modules/whatsapp/messaging';
import { TemplatesController, TemplateSync } from './modules/whatsapp/templates';

@Controller('health')
class Health {
  constructor(private db: Db, private queues: Queues) {}
  @Public() @Get()
  async check() {
    try { await Promise.all([this.db.$queryRaw`SELECT 1`, this.queues.redis.ping()]); return { status: 'ok' }; } catch { throw new ServiceUnavailableException('Database or Redis is unavailable'); }
  }
}

@Module({
  imports: [CoreModule],
  controllers: [Health, AuthController, CompanyController, BillingController, PaymentWebhooks, WhatsappWebhook, ChannelsController, TemplatesController, ContactsController, CampaignsController, MediaController, InboxController, FlowsController, AiController, AnalyticsController, SupportController, DeveloperController, StoreHooks, PublicApi, LinksController, LinkRedirect, AdminController],
  providers: [AuthService, Tenants, Wallets, Billing, Events, Graph, CreditLine, Messaging, Inbound, TemplateSync, Contacts, Campaigns, Ai, Flows, StoreEvents, ApiKeyGuard, Cron, { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_FILTER, useClass: ErrorFilter }],
})
export class AppModule {}
