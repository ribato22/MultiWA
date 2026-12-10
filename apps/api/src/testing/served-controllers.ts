// The controllers the API serves, for the meta-tests that check every route (role-route-coverage.spec.ts,
// test/body-validation.e2e-spec.ts).
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../app.module';

export type Controller = { name: string; prototype: Record<string, object> };

// The controllers of every module AppModule reaches, found as Nest's scanner finds them. An import may be a promise
// (ConfigModule.forRoot), a forwardRef(() => Module), or a dynamic module ({ module, controllers, imports }), whose
// own lists add to its class's. Each module is visited once: forwardRef imports go round in circles.
export async function servedControllers(): Promise<Set<Controller>> {
  const controllers = new Set<Controller>();
  const seen = new Set<unknown>();
  const visit = async (entry: any): Promise<void> => {
    let mod = await entry;
    if (mod.forwardRef) mod = mod.forwardRef();
    if (seen.has(mod)) return;
    seen.add(mod);
    const listed = (key: string): any[] => [...(Reflect.getMetadata(key, mod.module ?? mod) ?? []), ...(mod[key] ?? [])];
    for (const controller of listed(MODULE_METADATA.CONTROLLERS)) controllers.add(controller);
    for (const imported of listed(MODULE_METADATA.IMPORTS)) await visit(imported);
  };
  await visit(AppModule);
  return controllers;
}
