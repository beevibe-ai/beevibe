import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

/**
 * Fresh `QueryClient` per call, retries off, so a rejected `queryFn`
 * surfaces as `isError` on the first tick instead of being retried past
 * the test's timeout.
 *
 * The client is returned alongside the wrapper so a test can assert cache
 * effects directly — which keys a mutation invalidated, whether two
 * argument shapes landed in separate entries.
 */
export function queryWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }

  return { client, Wrapper };
}
