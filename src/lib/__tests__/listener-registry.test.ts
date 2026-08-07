import { describe, it, expect } from 'vitest';
import { createListenerRegistry } from '../listener-registry';

/**
 * The lifecycle rule behind MainWindow's event wiring.
 *
 * The bug this pins: registering a Tauri listener is async, and the effect that
 * does it re-runs on every pool switch. The old shape kept the handles in a ref
 * and a `mountedRef` flag beside it — but by the time a superseded run's
 * `listen()` resolved, the NEW run had already set that flag back to `true`, so
 * the stale handle was pushed onto the live list and its listener stayed
 * subscribed forever. Two listeners for one event is not a leak you can see: it
 * is every `fs-changed` refreshing the panes twice and every finished job
 * hydrating the list twice, for as many pool switches as the session had.
 */
describe('createListenerRegistry', () => {
  /** A listener whose registration resolves when the test says so. */
  function deferred() {
    let release: (() => void) | undefined;
    const removed: boolean[] = [];
    const factory = () =>
      new Promise<() => void>((resolve) => {
        release = () => resolve(() => removed.push(true));
      });
    return { factory, fire: () => release?.(), get removed() { return removed.length; } };
  }

  it('holds a listener that registered while it was alive', async () => {
    const registry = createListenerRegistry();
    const listener = deferred();
    const pending = registry.register(listener.factory);
    listener.fire();
    await pending;

    expect(registry.size).toBe(1);
    expect(listener.removed).toBe(0);
  });

  it('removes what it holds when disposed', async () => {
    const registry = createListenerRegistry();
    const listener = deferred();
    const pending = registry.register(listener.factory);
    listener.fire();
    await pending;

    registry.dispose();
    expect(listener.removed).toBe(1);
    expect(registry.size).toBe(0);
  });

  it('unlistens a registration that lands AFTER dispose instead of retaining it', async () => {
    // THE regression: the superseded effect run's promise resolving into a
    // registry that has already been torn down.
    const registry = createListenerRegistry();
    const listener = deferred();
    const pending = registry.register(listener.factory);

    registry.dispose(); // the effect re-ran; this run is history
    listener.fire(); // ...and only now does its `listen()` resolve
    await pending;

    expect(listener.removed).toBe(1);
    expect(registry.size).toBe(0);
  });

  it('never even starts a registration requested after dispose', async () => {
    const registry = createListenerRegistry();
    let started = 0;
    registry.dispose();
    await registry.register(async () => {
      started += 1;
      return () => {};
    });

    expect(started).toBe(0);
    expect(registry.size).toBe(0);
  });

  it('is disposed exactly once, however many times it is asked', async () => {
    const registry = createListenerRegistry();
    let removals = 0;
    await registry.register(async () => () => {
      removals += 1;
    });

    registry.dispose();
    registry.dispose();
    expect(removals).toBe(1);
    expect(registry.disposed).toBe(true);
  });

  it('lets a failed registration through to the caller without poisoning the rest', async () => {
    const registry = createListenerRegistry();
    await expect(
      registry.register(async () => {
        throw new Error('the webview said no');
      })
    ).rejects.toThrow('the webview said no');

    // The registry is still usable: one event refusing to register must not
    // take the other three down with it.
    await registry.register(async () => () => {});
    expect(registry.size).toBe(1);
  });
});
