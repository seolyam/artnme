import { useSyncExternalStore } from "react";

const noop = () => () => {};

/** False during SSR and the first client render, true after hydration. Lets a
 *  component render the server's markup first without a setState-in-effect. */
export function useHydrated() {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}
