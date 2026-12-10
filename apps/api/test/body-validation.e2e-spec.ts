// Every request body the API takes is a class the global ValidationPipe checks. A body typed inline, with an interface,
// or as one named field (@Body('x')) reaches the pipe as Object, String or Array, which it lets through unchecked: a
// wrong type then fails deep in a service as a 500, or is stored as sent. Also the API-key scopes the DTO accepts are
// the ones the controllers name. In the e2e suite: its swc build keeps the parameter types the check reads, which the
// unit build (esbuild) drops.
import 'reflect-metadata';
import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { MetadataScanner } from '@nestjs/core';
import { getMetadataStorage } from 'class-validator';
import { servedControllers } from '../src/testing/served-controllers';
import { API_KEY_SCOPES } from '../src/modules/auth/decorators/require-scope.decorator';

const UNCHECKED = new Set<unknown>([Object, String, Number, Boolean, Array, undefined]);

describe('request bodies', () => {
  it('are each a DTO class with validation rules, never an inline type, an interface or a single field', async () => {
    const unchecked: string[] = [];
    const scanner = new MetadataScanner();
    for (const controller of await servedControllers()) {
      for (const name of scanner.getAllMethodNames(controller.prototype)) {
        if (Reflect.getMetadata(PATH_METADATA, controller.prototype[name]) === undefined) continue;
        const args: Record<string, { index: number; data?: unknown }> =
          Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ?? {};
        const types: unknown[] = Reflect.getMetadata('design:paramtypes', controller.prototype, name) ?? [];
        for (const [key, arg] of Object.entries(args)) {
          if (Number(key.split(':')[0]) !== RouteParamtypes.BODY) continue;
          const type = types[arg.index] as (new (...args: never[]) => object) | undefined;
          const rules = type && !UNCHECKED.has(type) ? getMetadataStorage().getTargetValidationMetadatas(type, '', true, false) : [];
          if (arg.data !== undefined || rules.length === 0) unchecked.push(`${controller.name}.${name}`);
        }
      }
    }
    expect(unchecked).toEqual([]);
  });
});

describe('API-key scopes', () => {
  it('are the ones the controllers name, so a key can be given each and nothing else', () => {
    const snapshot = JSON.parse(
      readFileSync(path.resolve(__dirname, '../../../scripts/api-key-scopes.snapshot.json'), 'utf8'),
    ) as { routes: Record<string, string> };
    const named = new Set(
      Object.values(snapshot.routes).flatMap((v) => v.split(/[\s,|]+/)).filter((v) => /^[a-z]+:[a-z]+$/.test(v)),
    );
    expect([...API_KEY_SCOPES].sort()).toEqual([...named].sort());
  });
});
