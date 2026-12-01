import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export async function loadModule(file, { stubs = {}, globals = {} } = {}) {
  const context = vm.createContext({
    Buffer, Blob, FormData, AbortSignal, setTimeout, clearTimeout,
    setInterval, clearInterval, console: { log() {}, warn() {}, error() {} },
    process: { env: {}, argv: [] }, ...globals,
  });
  const modules = new Map();
  function create(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const source = fs.readFileSync(filename, 'utf8');
    const mod = new vm.SourceTextModule(source, {
      context, identifier: filename,
      initializeImportMeta(meta) { meta.url = new URL(`file:///${filename.replaceAll('\\', '/')}`).href; },
    });
    modules.set(filename, mod);
    return mod;
  }
  const entry = create(path.join(root, file));
  await entry.link((specifier, referrer) => {
    const resolved = specifier.startsWith('.') ? path.resolve(path.dirname(referrer.identifier), specifier) : specifier;
    const key = Object.hasOwn(stubs, resolved) ? resolved : specifier;
    if (Object.hasOwn(stubs, key)) {
      const values = stubs[key];
      const cacheKey = `stub:${key}`;
      if (!modules.has(cacheKey)) {
        modules.set(cacheKey, new vm.SyntheticModule(Object.keys(values), function () {
          for (const [name, value] of Object.entries(values)) this.setExport(name, value);
        }, { context }));
      }
      return modules.get(cacheKey);
    }
    // Restrict real imports to supplied source files; dependencies/database are mocked.
    if (!resolved.startsWith(root) || resolved.endsWith('/db/queries.js') || resolved.endsWith('\\db\\queries.js')) {
      throw new Error(`Unmocked dependency: ${specifier}`);
    }
    return create(resolved);
  });
  await entry.evaluate();
  return entry.namespace;
}

export const helperStubs = {
  dayjs: { default: Object.assign(() => {}, { extend() {} }) },
  'dayjs/plugin/utc.js': { default() {} },
  '../db/queries.js': { GLOBAL: 'fixture', getConfig: (_id, _key, fallback) => fallback, setConfig() {} },
};

export function fakeClock() {
  let now = 1000000, nextId = 1;
  const jobs = new Map();
  const set = (fn, ms, repeat) => {
    const handle = { id: nextId++, unref() {} };
    jobs.set(handle, { fn, at: now + ms, ms, repeat });
    return handle;
  };
  const drain = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  return {
    globals: {
      Date: class extends Date { static now() { return now; } },
      setTimeout: (fn, ms) => set(fn, ms, false), clearTimeout: id => jobs.delete(id),
      setInterval: (fn, ms) => set(fn, ms, true), clearInterval: id => jobs.delete(id),
    },
    now: () => now,
    count: () => jobs.size,
    async advance(ms) {
      const target = now + ms;
      await drain();
      while (true) {
        const next = [...jobs].filter(([, j]) => j.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, job] = next;
        now = job.at;
        if (job.repeat) job.at += job.ms; else jobs.delete(id);
        job.fn();
        await drain();
      }
      now = target;
      await drain();
    },
  };
}

/** A tiny dayjs-like clock pinned to WAT (UTC+1) — enough for the scheduling code under test. */
export function makeWat(offsetMin = 60) {
  const OFF = offsetMin * 60000;
  class W {
    constructor(ms) { this.ms = ms; }
    get local() { return new Date(this.ms + OFF); }
    valueOf() { return this.ms; }
    _set(fn) { const d = this.local; fn(d); return new W(d.getTime() - OFF); }
    hour(h) { return h === undefined ? this.local.getUTCHours() : this._set((d) => d.setUTCHours(h)); }
    minute(m) { return m === undefined ? this.local.getUTCMinutes() : this._set((d) => d.setUTCMinutes(m)); }
    second(s) { return s === undefined ? this.local.getUTCSeconds() : this._set((d) => d.setUTCSeconds(s)); }
    millisecond(x) { return this._set((d) => d.setUTCMilliseconds(x)); }
    day() { return this.local.getUTCDay(); }
    date() { return this.local.getUTCDate(); }
    month() { return this.local.getUTCMonth(); }
    add(n, unit) { return new W(this.ms + n * { day: 86400000, hour: 3600000, minute: 60000 }[unit]); }
    format(f) {
      const d = this.local, p = (x) => String(x).padStart(2, '0');
      return f.replace('YYYY', d.getUTCFullYear()).replace('MM', p(d.getUTCMonth() + 1)).replace('DD', p(d.getUTCDate()))
        .replace('HH', p(d.getUTCHours())).replace('mm', p(d.getUTCMinutes()));
    }
  }
  return (ts) => new W(ts === undefined ? Date.now() : Number(ts));
}

/** nextOccurrence (rf/commands/productivity.js) on top of makeWat, for stubbing. */
export function makeNextOccurrence(wat) {
  return (schedule, from = Date.now()) => {
    if (schedule.type === 'interval') return from + schedule.ms;
    const base = wat(from);
    let d = base.hour(schedule.hh).minute(schedule.mm).second(0).millisecond(0);
    if (schedule.type === 'daily') return d.valueOf() <= from ? d.add(1, 'day').valueOf() : d.valueOf();
    const target = schedule.dow === 7 ? 0 : schedule.dow;
    while (d.day() !== target || d.valueOf() <= from) d = d.add(1, 'day');
    return d.valueOf();
  };
}
