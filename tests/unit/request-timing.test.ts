import { describe, expect, it } from 'vitest';
import { getRequestContext, openRequestContext } from '../../src/core/request-context.js';
import { addTiming, serverTimingHeader, timed, timingsForLog } from '../../src/core/request-timing.js';

describe('request-timing', () => {
  it('fuera de un pedido no registra nada y devuelve el resultado', async () => {
    await expect(timed('wsfe_x', async () => 42)).resolves.toBe(42);
    expect(getRequestContext()).toBeUndefined();
  });

  it('acumula etapas del pedido, suma las repetidas y las mide aunque fallen', async () => {
    const request = {};
    await new Promise<void>((resolve, reject) => {
      openRequestContext(request, {}, () => {
        (async () => {
          await timed('wsfe_FECAESolicitar', async () => 'ok');
          await timed('wsfe_FECAESolicitar', async () => 'ok');
          await expect(
            timed('wsaa login', async () => {
              throw new Error('caído');
            })
          ).rejects.toThrow('caído');
          addTiming('espera_lock', 12.34);

          const timings = getRequestContext()!.timings!;
          expect(timings.map((t) => [t.name, t.count])).toEqual([
            ['wsfe_FECAESolicitar', 2],
            ['wsaa_login', 1],
            ['espera_lock', 1]
          ]);
          expect(serverTimingHeader(timings)).toMatch(
            /^wsfe_FECAESolicitar;dur=[\d.]+, wsaa_login;dur=[\d.]+, espera_lock;dur=12\.3$/
          );
          expect(Object.keys(timingsForLog(timings))).toEqual([
            'wsfe_FECAESolicitar(x2)',
            'wsaa_login',
            'espera_lock'
          ]);
        })().then(resolve, reject);
      });
    });
  });
});
