import { assertRenameEntry } from './rename-journal';

describe('[platform] rename journal entries', () => {
  it('accepts the shapes the config format replays', () => {
    for (const e of [
      { kind: 'table', from: 'vehicles', to: 'cars' },
      { kind: 'column', from: 'vehicles.puc', to: 'vehicles.puc_expiry' },
      { kind: 'state', from: 'car_drop.pending_receive', to: 'car_drop.pending_pickup' },
      { kind: 'transition', from: 'car_drop.receive', to: 'car_drop.accept' },
      { kind: 'role', from: 'hub_manager', to: 'hub_lead' },
    ] as const) {
      expect(() => assertRenameEntry(e)).not.toThrow();
    }
  });

  it.each([
    [{ kind: 'column', from: 'vehicles.puc', to: 'vehicles.puc' }],
    [{ kind: 'column', from: 'puc', to: 'puc_expiry' }],
    [{ kind: 'column', from: 'vehicles.puc', to: 'cars.puc' }],
    [{ kind: 'state', from: 'car_drop.a.b', to: 'car_drop.c' }],
    [{ kind: 'table', from: '', to: 'cars' }],
    [{ kind: 'planet', from: 'a', to: 'b' }],
  ] as const)('refuses %j', (e) => {
    expect(() => assertRenameEntry(e as never)).toThrow();
  });
});
