// The API's modules import one another without a cycle. Nest boots a cycle only through forwardRef, so this fails on
// the first forwardRef import that comes back. A module that one below it needs hands its work down instead:
// AutomationModule and MessagesModule call EngineManagerService's useAutomation and useGatedText.
// Not in the coverage run: importing AppModule loads every module file (pnpm --filter api test:meta runs it).
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { expect, it } from 'vitest';
import { AppModule } from './app.module';

it('no module imports another through forwardRef', async () => {
  const forwardRefs: string[] = [];
  const seen = new Set<unknown>();
  // An import may be a promise (ConfigModule.forRoot), a forwardRef, or a dynamic module ({ module, imports }).
  const visit = async (entry: any, from: string): Promise<void> => {
    let mod = await entry;
    if (mod.forwardRef) {
      mod = mod.forwardRef();
      forwardRefs.push(`${from} -> ${(mod.module ?? mod).name}`);
    }
    if (seen.has(mod)) return;
    seen.add(mod);
    const name = (mod.module ?? mod).name;
    for (const imported of [...(Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod.module ?? mod) ?? []), ...(mod.imports ?? [])]) {
      await visit(imported, name);
    }
  };
  await visit(AppModule, 'AppModule');
  expect(seen.size).toBeGreaterThan(20);
  expect(forwardRefs).toEqual([]);
});
