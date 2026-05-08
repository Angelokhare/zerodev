/**
 * WalletProviderWrapper.tsx
 *
 * Wrap your app's root with this component to enable wallet connectivity.
 *
 * Required packages:
 *   npm install @solana/wallet-adapter-react @solana/wallet-adapter-react-ui
 *   npm install @solana/wallet-adapter-wallets @solana/wallet-adapter-base
 *   npm install @solana/web3.js
 *
 * Also import the default wallet adapter CSS somewhere (e.g. in main.tsx or App.tsx):
 *   import "@solana/wallet-adapter-react-ui/styles.css";
 */

import { useMemo } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import {
  PhantomWalletAdapter,
  SolflareWalletAdapter,
  CoinbaseWalletAdapter,
  TorusWalletAdapter,
} from "@solana/wallet-adapter-wallets";
import SponsoredSplTransfer from "./SponsoredSplTransfer";

// This matches the pre-filled RPC in SponsoredSplTransfer
const SOLANA_RPC =
  "https://mainnet.helius-rpc.com/?api-key=e7c7ed5d-f269-4ee9-81c7-324ee2667cbc";

export default function App() {
  const wallets = useMemo(
    () => [
      new PhantomWalletAdapter(),
      new SolflareWalletAdapter(),
      new CoinbaseWalletAdapter(),
      new TorusWalletAdapter(),
    ],
    []
  );

  return (
    <ConnectionProvider endpoint={SOLANA_RPC}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <SponsoredSplTransfer />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}