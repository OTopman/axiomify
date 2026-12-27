// Shared NestJS 11 module/controller/DTO factory (used by both Express & Fastify platform adapters)
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Module,
  Param,
  Post,
  Query,
  Res,
  UnauthorizedException,
  ValidationPipe,
} = require('@nestjs/common');
const {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} = require('class-validator');

function decorateClass(decorators, target) {
  for (let i = decorators.length - 1; i >= 0; i--) {
    decorators[i](target);
  }
}
function decorateProp(decorators, proto, key) {
  for (let i = decorators.length - 1; i >= 0; i--) {
    decorators[i](proto, key);
  }
}
function decorateMethod(decorators, proto, key) {
  let desc = Object.getOwnPropertyDescriptor(proto, key);
  for (let i = decorators.length - 1; i >= 0; i--) {
    desc = decorators[i](proto, key, desc) || desc;
  }
  Object.defineProperty(proto, key, desc);
}

export class CreateUserDto {}
decorateProp([IsString(), MinLength(2), MaxLength(80)], CreateUserDto.prototype, 'name');
decorateProp([IsEmail()], CreateUserDto.prototype, 'email');
decorateProp([IsInt(), Min(18), Max(120)], CreateUserDto.prototype, 'age');
decorateProp([IsIn(['admin', 'member', 'viewer'])], CreateUserDto.prototype, 'role');
decorateProp(
  [IsArray(), ArrayMaxSize(10), IsString({ each: true }), MinLength(1, { each: true }), MaxLength(32, { each: true })],
  CreateUserDto.prototype,
  'tags',
);
decorateProp([IsOptional(), IsString(), MaxLength(300)], CreateUserDto.prototype, 'bio');

export function createNestAppModule(isFastify) {
  class BenchController {
    ping() {
      return { ok: true, msg: 'pong' };
    }

    userPost(id, postId, include, limit, sort) {
      return {
        userId: id,
        postId,
        include: String(include || ''),
        limit: Number(limit || '10'),
        sort: String(sort || 'asc'),
      };
    }

    createUser(dto) {
      return { id: 'usr_1', ...dto };
    }

    protectedRoute(headers, res) {
      const reqId = nextRequestId(headers['x-request-id']);
      if (isFastify) {
        res.header('x-request-id', reqId);
        for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
          res.header(k, v);
        }
      } else {
        res.setHeader('x-request-id', reqId);
        for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
          res.setHeader(k, v);
        }
      }
      if (headers['authorization'] !== AUTH_TOKEN) {
        throw new UnauthorizedException('Unauthorized');
      }
      return { user: 'u_42', ok: true };
    }

    mem() {
      return getMemorySnapshot();
    }
  }

  decorateMethod([Get('ping')], BenchController.prototype, 'ping');

  Param('id')(BenchController.prototype, 'userPost', 0);
  Param('postId')(BenchController.prototype, 'userPost', 1);
  Query('include')(BenchController.prototype, 'userPost', 2);
  Query('limit')(BenchController.prototype, 'userPost', 3);
  Query('sort')(BenchController.prototype, 'userPost', 4);
  decorateMethod([Get('users/:id/posts/:postId')], BenchController.prototype, 'userPost');

  Body()(BenchController.prototype, 'createUser', 0);
  Reflect.defineMetadata('design:paramtypes', [CreateUserDto], BenchController.prototype, 'createUser');
  decorateMethod([Post('users'), HttpCode(201)], BenchController.prototype, 'createUser');

  Headers()(BenchController.prototype, 'protectedRoute', 0);
  Res({ passthrough: true })(BenchController.prototype, 'protectedRoute', 1);
  decorateMethod([Get('protected')], BenchController.prototype, 'protectedRoute');

  decorateMethod([Get('_mem')], BenchController.prototype, 'mem');

  decorateClass([Controller()], BenchController);

  class AppModule {}
  decorateClass([Module({ controllers: [BenchController] })], AppModule);

  return {
    AppModule,
    validationPipe: new ValidationPipe({ whitelist: true, transform: true }),
  };
}
