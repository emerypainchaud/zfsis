/**
 * A set of event listeners that belongs to ONE run of an effect.
 *
 * The problem it solves: registering a Tauri listener is asynchronous, so a
 * `listen()` started by one run of an effect can resolve after that run has been
 * torn down and a new one has taken its place. The shape this replaces kept the
 * handles in a ref and a "still mounted" flag beside it, which cannot tell those
 * two situations apart — by the time the promise resolved the flag had been set
 * back to `true` by the NEW run, so the stale handle was pushed onto the live
 * list. Every pool switch then left an extra listener alive: each `fs-changed`
 * refreshed the panes twice, each finished job hydrated the list twice, and the
 * cleanup could only ever unlisten as many handles as it knew about.
 *
 * The invariant here is per-registry rather than per-component: a registry
 * created inside an effect run is captured by that run's closure, so a stale
 * promise can only ever resolve into the registry that started it — and that
 * registry is disposed, which makes the handle unlisten itself immediately
 * instead of joining the live set.
 *
 * Deliberately generic over `() => void` rather than importing Tauri's
 * `UnlistenFn`: the rule is about the lifecycle, not about who emits the events,
 * and this way it is testable without a webview.
 */
export interface ListenerRegistry {
  /**
   * Register one listener. Resolves once it is live and held, or - if this
   * registry was already disposed - once the listener it created has been
   * removed again. Never leaks and never retains after `dispose`.
   */
  register(factory: () => Promise<() => void>): Promise<void>;
  /** Remove every listener this registry holds, and refuse any that arrive later. */
  dispose(): void;
  /** How many listeners are live right now. */
  readonly size: number;
  readonly disposed: boolean;
}

export function createListenerRegistry(): ListenerRegistry {
  const unlisteners: Array<() => void> = [];
  let disposed = false;

  return {
    async register(factory) {
      // Already superseded: do not even start. A `listen()` we never make is one
      // we can never have to unmake.
      if (disposed) return;

      const unlisten = await factory();

      // Disposed WHILE the registration was in flight. The handle is real and
      // the listener is live, so it has to be removed here - the cleanup that
      // ran already had nothing to remove it with.
      if (disposed) {
        unlisten();
        return;
      }
      unlisteners.push(unlisten);
    },

    dispose() {
      disposed = true;
      while (unlisteners.length) unlisteners.pop()?.();
    },

    get size() {
      return unlisteners.length;
    },

    get disposed() {
      return disposed;
    },
  };
}
