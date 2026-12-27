// NestJS 11 on @nestjs/platform-fastify + ValidationPipe (class-validator)
import { createRequire } from 'node:module';
import { createNestAppModule } from './nest-shared.mjs';

const require = createRequire(import.meta.url);
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');

const port = parseInt(process.argv[2] || '3212', 10);
const { AppModule, validationPipe } = createNestAppModule(true);

const app = await NestFactory.create(AppModule, new FastifyAdapter({ logger: false }), {
  logger: false,
});
app.useGlobalPipes(validationPipe);
await app.listen(port, '127.0.0.1');
process.stdout.write('READY\n');

process.on('SIGTERM', async () => {
  await app.close();
  process.exit(0);
});
