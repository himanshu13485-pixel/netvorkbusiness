import 'reflect-metadata';
import { config } from './core/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { Realtime } from './core/realtime';

async function main() {
  const log = new Logger('Main');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger: config.isProd ? ['log', 'warn', 'error'] : undefined });
  app.enableShutdownHooks();
  if (!config.runsHttp) { await app.init(); return log.log('Worker started'); }
  app.setGlobalPrefix('api');
  app.set('trust proxy', config.isProd ? 1 : false);
  app.set('query parser', 'simple'); // no nested objects from query strings
  app.useBodyParser('json', { limit: '4mb' }); // Meta payloads can reach 3 MB
  app.use(helmet({ crossOriginResourcePolicy: false }), cookieParser());
  app.enableCors({ origin: config.WEB_URL, credentials: true });
  app.get(Realtime).attach(app.getHttpServer());
  await app.listen(config.PORT);
  log.log(`API on port ${config.PORT} (${config.APP_ROLE}, ${config.NODE_ENV})`);
}
main().catch((e) => { console.error(e); process.exit(1); });
