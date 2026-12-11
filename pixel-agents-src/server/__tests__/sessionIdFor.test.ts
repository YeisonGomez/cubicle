import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentStateStore } from '../src/agentStateStore.js';
import { sessionIdFor } from '../src/office/sessionHost.js';

/** Almacén mínimo: sessionIdFor solo recorre `values()`. */
function storeOf(agents: Array<{ id: number; directoryName: string; sessionId: string; isExternal: boolean }>): AgentStateStore {
  return { values: () => agents.values() } as unknown as AgentStateStore;
}

describe('sessionIdFor', () => {
  let dir: string;
  const prev = process.env.OFICINA_DIR;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubicle-sid-'));
    process.env.OFICINA_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.OFICINA_DIR;
    else process.env.OFICINA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const remember = (m: Record<string, string>): void => fs.writeFileSync(path.join(dir, 'sesiones.json'), JSON.stringify(m));

  it('la recordada gana a una bifurcación observada en la misma carpeta', () => {
    remember({ Core: 'real' });
    const store = storeOf([
      { id: 3, directoryName: 'Core', sessionId: 'fork', isExternal: true },
      { id: 7, directoryName: 'Core', sessionId: 'real', isExternal: true },
    ]);
    expect(sessionIdFor(store, 'Core')).toBe('real');
  });

  it('la terminal propia gana a la recordada', () => {
    remember({ Core: 'vieja' });
    const store = storeOf([
      { id: 3, directoryName: 'Core', sessionId: 'fork', isExternal: true },
      { id: 9, directoryName: 'Core', sessionId: 'terminal', isExternal: false },
    ]);
    expect(sessionIdFor(store, 'Core')).toBe('terminal');
  });

  it('sin recordada, la observada más antigua', () => {
    const store = storeOf([
      { id: 8, directoryName: 'Core', sessionId: 'b', isExternal: true },
      { id: 2, directoryName: 'Core', sessionId: 'a', isExternal: true },
    ]);
    expect(sessionIdFor(store, 'Core')).toBe('a');
    expect(sessionIdFor(store, 'Otro')).toBeNull();
  });
});
