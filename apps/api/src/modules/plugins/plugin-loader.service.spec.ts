// The plugin loader against real plugin files in a temporary PLUGINS_DIR: which it loads, what each one hears, and
// that a plugin that throws reaches neither the emitter nor the other listeners.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginLoaderService } from './plugin-loader.service';

/** What the plugins report, in order: [hook, plugin, ...what it got]. */
const calls: unknown[][] = ((globalThis as any).__pluginCalls = []);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A plugin as an operator installs one: a folder with its entry file. */
function install(dir: string, folder: string, files: Record<string, string>) {
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, folder, file, '..'), { recursive: true });
    writeFileSync(join(dir, folder, file), body);
  }
}

const recorder = (name: string, events: string[]) => `export default {
  name: '${name}', version: '1.0.0', events: ${JSON.stringify(events)},
  onInit(ctx) { globalThis.__pluginCalls.push(['init', this.name, ctx.config]); },
  onEvent(event, data) { globalThis.__pluginCalls.push(['event', this.name, event, data]); },
  onDestroy() { globalThis.__pluginCalls.push(['destroy', this.name]); },
};`;

describe('PluginLoaderService', () => {
  let dir: string;
  let events: EventEmitter2;
  const loaderFor = (pluginsDir: string) =>
    new PluginLoaderService(
      { get: (key: string) => ({ PLUGINS_DIR: pluginsDir, NODE_ENV: 'test', DATABASE_URL: 'postgresql://user:secret@db/multiwa' })[key] } as any,
      events,
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'multiwa-plugins-'));
    calls.length = 0;
    events = new EventEmitter2({ wildcard: true, delimiter: '.' }); // as the app configures it
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads each valid plugin, from index.mjs or its package.json main, and skips the rest', async () => {
    install(dir, 'echo', { 'index.mjs': recorder('echo', ['message.received']) });
    install(dir, 'all', { 'package.json': '{"main": "lib/entry.mjs"}', 'lib/entry.mjs': recorder('all', ['*']) });
    install(dir, 'nameless', { 'index.mjs': "export default { version: '1.0.0', events: ['x'] };" });
    install(dir, 'broken-init', { 'index.mjs': "export default { name: 'broken-init', events: ['x'], onInit() { throw new Error('no'); } };" });
    install(dir, 'no-entry', { 'README.md': 'nothing to load' });
    writeFileSync(join(dir, 'loose-file.mjs'), recorder('loose', ['*'])); // not in a folder
    const loader = loaderFor(dir);

    await loader.onModuleInit();

    expect(loader.getLoadedPlugins().map((p) => p.name).sort()).toEqual(['all', 'echo']);
    expect(loader.getLoadedPlugins().find((p) => p.name === 'echo')).toEqual({ name: 'echo', version: '1.0.0', description: undefined, events: ['message.received'] });
    // The database URL never reaches a plugin, whatever the environment holds
    expect(calls.filter((c) => c[0] === 'init')).toContainEqual(['init', 'echo', { NODE_ENV: 'test', API_PORT: undefined, DATABASE_URL: undefined }]);
  });

  it('gives each plugin the events it subscribed to, and every event to a "*" plugin', async () => {
    install(dir, 'echo', { 'index.mjs': recorder('echo', ['message.received']) });
    install(dir, 'all', { 'index.mjs': recorder('all', ['*']) });
    await loaderFor(dir).onModuleInit();

    events.emit('message.received', { id: 'm1' });
    events.emit('connection.ready', { profileId: 'p1' });
    await settle();

    // In the order the folders were read, which the filesystem decides
    const heard = calls.filter((c) => c[0] === 'event');
    expect(heard).toHaveLength(3);
    expect(heard).toEqual(
      expect.arrayContaining([
        ['event', 'echo', 'message.received', { id: 'm1' }],
        ['event', 'all', 'message.received', { id: 'm1' }],
        ['event', 'all', 'connection.ready', { profileId: 'p1' }],
      ]),
    );
  });

  it('keeps a plugin that throws, even before it returns, away from the emitter and the listeners after it', async () => {
    install(dir, 'throws', { 'index.mjs': "export default { name: 'throws', events: ['*'], onEvent() { throw new Error('plugin bug'); } };" });
    install(dir, 'rejects', { 'index.mjs': "export default { name: 'rejects', events: ['*'], async onEvent() { throw new Error('async bug'); } };" });
    install(dir, 'echo', { 'index.mjs': recorder('echo', ['message.sent']) });
    await loaderFor(dir).onModuleInit();
    const after: unknown[] = [];
    events.on('message.sent', (payload) => after.push(payload)); // as the metrics and webhook listeners do

    expect(() => events.emit('message.sent', { id: 'm2' })).not.toThrow();
    await settle();

    expect(after).toEqual([{ id: 'm2' }]);
    expect(calls).toContainEqual(['event', 'echo', 'message.sent', { id: 'm2' }]);
  });

  // A plugin whose events were a string was logged as failed, yet kept, and heard each event its string contained
  // ('message.received' heard 'message'). Of two plugins with one name, the second replaced the first, never shut down.
  it('skips a plugin whose events are not a list of names, and a second plugin of the same name', async () => {
    install(dir, 'string-events', {
      'index.mjs': "export default { name: 'string-events', events: 'message.received', onEvent(e) { globalThis.__pluginCalls.push(['event', 'string-events', e]); } };",
    });
    install(dir, 'number-events', { 'index.mjs': "export default { name: 'number-events', events: [1] };" });
    install(dir, 'twin-a', { 'index.mjs': recorder('twin', ['x']) });
    install(dir, 'twin-b', { 'index.mjs': recorder('twin', ['x']) });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const loader = loaderFor(dir);
    await loader.onModuleInit();
    events.emit('message', { id: 'm3' });
    await settle();

    expect(loader.getLoadedPlugins().map((p) => p.name)).toEqual(['twin']);
    expect(calls.filter((c) => c[1] === 'string-events')).toEqual([]);
    expect(calls.filter((c) => c[0] === 'init')).toHaveLength(1); // the second twin never starts
    expect(warn.mock.calls.map(([line]) => String(line)).filter((line) => !line.includes('twin')).sort()).toEqual([
      'Plugin number-events: needs a name and a list of event names, skipping',
      'Plugin string-events: needs a name and a list of event names, skipping',
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Plugin twin-[ab]: a plugin named twin is loaded already, skipping$/));
    warn.mockRestore();
  });

  it('loads named exports, falls back from a broken package.json, and gives a plugin its own logger', async () => {
    const said = ['log', 'warn', 'error'].map((level) => vi.spyOn(Logger.prototype, level as 'log').mockImplementation(() => undefined));
    install(dir, 'named', {
      'package.json': '{ not json',
      'index.mjs': "export const name = 'named'; export const events = ['x']; export function onInit(ctx) { ctx.logger.log('up'); ctx.logger.warn('slow'); ctx.logger.error('down'); }",
    });
    install(dir, 'deaf', { 'index.mjs': "export default { name: 'deaf', events: ['*'] };" }); // no onEvent
    const loader = loaderFor(dir);
    await loader.onModuleInit();
    expect(() => events.emit('x', {})).not.toThrow();

    expect(loader.getLoadedPlugins().map((p) => p.name).sort()).toEqual(['deaf', 'named']);
    expect(said.map((spy) => spy.mock.calls.filter(([line]) => ['up', 'slow', 'down'].includes(line)).flat())).toEqual([['up'], ['slow'], ['down']]);
    said.forEach((spy) => spy.mockRestore());
  });

  it('logs a plugin whose shutdown throws, and still shuts the others down', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    install(dir, 'a-stuck', { 'index.mjs': "export default { name: 'a-stuck', events: ['x'], onDestroy() { throw new Error('busy'); } };" });
    install(dir, 'echo', { 'index.mjs': recorder('echo', ['x']) });
    const loader = loaderFor(dir);
    await loader.onModuleInit();
    await expect(loader.onModuleDestroy()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('Plugin a-stuck destroy error: busy');
    expect(calls).toContainEqual(['destroy', 'echo']);
    error.mockRestore();
  });

  it('loads from ./plugins in the working directory when PLUGINS_DIR is unset', async () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      install(join(dir, 'plugins'), 'echo', { 'index.mjs': recorder('echo', ['x']) });
      const loader = new PluginLoaderService({ get: () => undefined } as any, events);
      await loader.onModuleInit();
      expect(loader.getLoadedPlugins().map((p) => p.name)).toEqual(['echo']);
    } finally {
      cwd.mockRestore();
    }
  });

  it('calls each plugin on shutdown, and creates a missing plugins folder', async () => {
    install(dir, 'echo', { 'index.mjs': recorder('echo', ['x']) });
    const loader = loaderFor(dir);
    await loader.onModuleInit();
    await loader.onModuleDestroy();
    expect(calls).toContainEqual(['destroy', 'echo']);

    const missing = join(dir, 'not-yet');
    const empty = loaderFor(missing);
    await empty.onModuleInit();
    expect(existsSync(missing)).toBe(true);
    expect(empty.getLoadedPlugins()).toEqual([]);
  });
});
