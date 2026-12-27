import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AxiomifyRequest } from '../src/types';
import { ValidationCompiler, ValidationError } from '../src/validation';

describe('ValidationCompiler', () => {
  it('skips validation silently if no schema is provided', () => {
    const compiler = new ValidationCompiler();
    compiler.compile('GET:/test', {});

    const req = { body: { anything: 'goes' } } as AxiomifyRequest;
    expect(() => compiler.execute('GET:/test', req)).not.toThrow();
  });

  it('passes valid body and writes parsed Zod data back to req.body', () => {
    const compiler = new ValidationCompiler();
    compiler.compile('POST:/users', {
      body: z.object({ age: z.string().transform(Number) }),
    });

    const req = { body: { age: '25' } } as AxiomifyRequest;
    compiler.execute('POST:/users', req);

    // The string '25' should be transformed to the number 25
    expect(req.body).toStrictEqual({ age: 25 });
  });

  it('throws ValidationError with structured map for invalid body', () => {
    const compiler = new ValidationCompiler();
    compiler.compile('POST:/users', {
      body: z.object({ name: z.string() }),
    });

    const req = { body: { name: 123 } } as unknown as AxiomifyRequest;

    try {
      compiler.execute('POST:/users', req);
    } catch (err: any) {
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.errors.body.name).toBeDefined();
    }
  });

  it('returns a human-readable error when a required body is missing entirely', () => {
    const compiler = new ValidationCompiler();
    compiler.compile('POST:/users', {
      body: z.object({ name: z.string() }),
    });

    const req = { body: undefined } as unknown as AxiomifyRequest;

    try {
      compiler.execute('POST:/users', req);
    } catch (err: any) {
      expect(err.errors.body['_root']).toBe(
        'The request body is missing or empty',
      );
    }
  });

  it('validates query and params independently', () => {
    const compiler = new ValidationCompiler();
    compiler.compile('GET:/search/:id', {
      query: z.object({ q: z.string() }),
      params: z.object({ id: z.string().uuid() }),
    });

    const req = {
      query: { q: 'test' },
      params: { id: 'invalid-uuid' },
    } as unknown as AxiomifyRequest;

    try {
      compiler.execute('GET:/search/:id', req);
    } catch (err: any) {
      expect(err.errors.params.id).toBeDefined();
      expect(err.errors.query).toBeUndefined();
    }
  });

  it('logs a one-time startup warning when a body schema falls back from AJV to Zod safeParse', () => {
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
    };
    const compiler = new ValidationCompiler(logger);

    // z.symbol() cannot be represented in JSON Schema 2020-12
    compiler.compile('POST:/unrepresentable', {
      body: z.object({ tag: z.symbol() }),
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('POST:/unrepresentable (body)');

    // Subsequent executions must still validate accurately via Zod without re-logging
    const sym = Symbol('ok');
    const validReq = { body: { tag: sym } } as unknown as AxiomifyRequest;
    expect(() =>
      compiler.execute('POST:/unrepresentable', validReq),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);

    const invalidReq = { body: { tag: 'nope' } } as unknown as AxiomifyRequest;
    expect(() => compiler.execute('POST:/unrepresentable', invalidReq)).toThrow(
      ValidationError,
    );
  });

  it('single-pass AJV strips unknown keys while preserving Zod overwrite checks (.trim/.toLowerCase)', () => {
    const compiler = new ValidationCompiler();

    // Pure structural schema: single-pass AJV with removeAdditional
    compiler.compile('POST:/pure', {
      body: z.object({
        name: z.string().min(2),
        age: z.number().int().min(18),
        nested: z.object({ tag: z.string() }),
      }),
    });
    const pureReq = {
      body: {
        name: 'Ada',
        age: 36,
        extra: 'strip-me',
        nested: { tag: 'ok', nestedExtra: 'strip-me-too' },
      },
    } as unknown as AxiomifyRequest;
    compiler.execute('POST:/pure', pureReq);
    expect(pureReq.body).toEqual({
      name: 'Ada',
      age: 36,
      nested: { tag: 'ok' },
    });

    // Schema with .trim() / .toLowerCase() MUST NOT skip Zod parse
    compiler.compile('POST:/overwrite', {
      body: z.object({
        email: z.string().trim().toLowerCase(),
      }),
    });
    const ovReq = {
      body: { email: '  ADA@EXAMPLE.COM  ', extra: 'gone' },
    } as unknown as AxiomifyRequest;
    compiler.execute('POST:/overwrite', ovReq);
    expect(ovReq.body).toEqual({ email: 'ada@example.com' });
  });
});
