// RailScope: the WagmiProvider and QueryClientProvider the wallet pages need.
//
// It wraps the whole of both shells in App.tsx, not only the stablecoin routes,
// so a linked wallet stays connected from page to page. So every page, the
// treasury's included, loads wagmi and builds its config, once, when ./wagmi.ts
// is imported.

import { useMemo } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { wagmiConfig } from "./wagmi";

export function RailScope({ children }: { children: React.ReactNode }) {
  const queryClient = useMemo(() => new QueryClient(), []);
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
}
