/**
 * SponsoredSplTransfer.tsx
 *
 * Self-contained: includes WalletProvider + modal CSS import.
 * FIX: missing `import "@solana/wallet-adapter-react-ui/styles.css"` was
 *      making the wallet-select modal open but render invisible.
 *
 * Required packages:
 *   npm install @solana/wallet-adapter-react @solana/wallet-adapter-react-ui
 *   npm install @solana/wallet-adapter-wallets @solana/wallet-adapter-base
 *   npm install @solana/web3.js @solana/kit @zerodev/solana-sponsorship-sdk bs58
 */

// ── THE FIX: this one import is why "Connect Wallet" appeared broken ──────────
import "@solana/wallet-adapter-react-ui/styles.css";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import bs58 from "bs58";
import {
  compileTransaction,
  getTransactionEncoder,
  getTransactionDecoder,
  createSolanaRpc,
  mainnet,
  address,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  partiallySignTransactionMessageWithSigners,
  createNoopSigner,
  getProgramDerivedAddress,
  getBase64EncodedWireTransaction,
  type Address,
  type TransactionSigner,
} from "@solana/kit";
import {
  createSponsorshipRpc,
  sponsorTransaction,
  SponsorshipError,
} from "@zerodev/solana-sponsorship-sdk";
import {
  ConnectionProvider,
  WalletProvider,
  useWallet,
  useConnection,
} from "@solana/wallet-adapter-react";
import { WalletModalProvider, useWalletModal } from "@solana/wallet-adapter-react-ui";
import {
  PhantomWalletAdapter,
  SolflareWalletAdapter,
  CoinbaseWalletAdapter,
  TorusWalletAdapter,
} from "@solana/wallet-adapter-wallets";
import { Transaction, VersionedTransaction } from "@solana/web3.js";


import { getAddressEncoder} from "@solana/kit";

// ─── Config ────────────────────────────────────────────────────────────────────
const SOLANA_RPC =
  "https://mainnet.helius-rpc.com/?api-key=e7c7ed5d-f269-4ee9-81c7-324ee2667cbc";

const DEFAULTS = {
  solanaRpc:   SOLANA_RPC,
//   zerodevRpc:  "https://rpc.zerodev.app/api/v3/svm/9a2ca961-7d14-47e4-babc-437165ca6ab6/chain/9034109930",
  // Change this line in DEFAULTS:
  zerodevRpc: "https://rpc.zerodev.app/api/v3/svm/848ffeda-d43d-4da5-9648-9b0b148c57ea/chain/9034109930",
    // zerodevRpc: "http://localhost:3001/zerodev-proxy/api/v3/svm/848ffeda-d43d-4da5-9648-9b0b148c57ea/chain/9034109930",
  mintAddress: "5gsDMgG3p1xZR7qvbS88EjNSDesBdJjYH7PGemUgpump",
  amount:      "1",
  decimals:    "6",
  recipients:  [
    // "2BUvu6RZVKtTFHFQAD9VQzKFj5vyoAPoCF6t9rsZgJQP",
    "GvYs2iLciU9EGHQJN9qrTrvBxde97eZ5BMexUdML7u3h",
  ],
};

// ─── Program Addresses ─────────────────────────────────────────────────────────
const TOKEN_PROGRAM  = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM    = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJe1bsT");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

const READONLY        = 0;
const WRITABLE        = 1;
const READONLY_SIGNER = 2;
const WRITABLE_SIGNER = 3;

// ─── Types ─────────────────────────────────────────────────────────────────────
interface TokenAccountInfo {
  mint: string;
  tokenAmount: { amount: string; decimals: number; uiAmount: number | null };
  tokenAccount: string;
}

type LogEntry       = { type: "info" | "success" | "error" | "step"; text: string };
type TransferStatus = "idle" | "running" | "success" | "error";

interface FormState {
  solanaRpc:   string;
  zerodevRpc:  string;
  mintAddress: string;
  amount:      string;
  decimals:    string;
  recipients:  string[];
}

// ─── Helpers ───────────────────────────────────────────────────────────────────
// ✅ CORRECT

const addressEncoder = getAddressEncoder();

async function findAta(owner: string, mint: string): Promise<Address> {
  const [ataAddress] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [
      addressEncoder.encode(address(owner)),       // wallet
      addressEncoder.encode(TOKEN_PROGRAM),          // token program
      addressEncoder.encode(address(mint)),          // mint
    ],
  });
  return ataAddress;
}

function buildCreateAtaIdempotentIx(
  payerAddress: Address,
  ataAddress: Address,
  ownerAddress: Address,
  mintAddress: Address,
) {
  return {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: payerAddress,   role: WRITABLE_SIGNER },
      { address: ataAddress,     role: WRITABLE },
      { address: ownerAddress,   role: READONLY },
      { address: mintAddress,    role: READONLY },
      { address: SYSTEM_PROGRAM, role: READONLY },
      { address: TOKEN_PROGRAM,  role: READONLY },
    ],
    data: new Uint8Array([1]),
  };
}

function buildTransferCheckedIx(
  source: Address,
  mint: Address,
  destination: Address,
  authoritySigner: TransactionSigner,
  amount: bigint,
  decimals: number,
) {
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, amount, true);
  data[9] = decimals;
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [
      { address: source,                  role: WRITABLE },
      { address: mint,                    role: READONLY },
      { address: destination,             role: WRITABLE },
      { address: authoritySigner.address, role: READONLY_SIGNER, signer: authoritySigner },
    ],
    data,
  };
}

function buildWalletSigner(
  walletAddress: Address,
  signTransactionFn: (tx: Transaction | VersionedTransaction) => Promise<Transaction | VersionedTransaction>,
): TransactionSigner {
  return {
    address: walletAddress,
    signTransactions: async (transactions) => {
      const signed: typeof transactions[number][] = [];
      for (const tx of transactions) {
        const wireBytes = getBase64EncodedWireTransaction(
          tx as Parameters<typeof getBase64EncodedWireTransaction>[0],
        );
        const txBytes = Buffer.from(wireBytes, "base64");

        let adaptedTx: Transaction | VersionedTransaction;
        try {
          adaptedTx = VersionedTransaction.deserialize(txBytes);
        } catch {
          adaptedTx = Transaction.from(txBytes);
        }

        const signedAdapted = await signTransactionFn(adaptedTx);

        let sigBytes: Uint8Array;
        if (signedAdapted instanceof VersionedTransaction) {
          sigBytes = signedAdapted.signatures[0];
        } else {
          const sig = signedAdapted.signatures.find(
            (s) => s.publicKey.toBase58() === walletAddress,
          );
          sigBytes = sig?.signature ?? new Uint8Array(64);
        }

        signed.push({
          ...tx,
          signatures: {
            ...(tx as Record<string, unknown>).signatures as Record<string, unknown>,
            [walletAddress]: sigBytes,
          },
        } as typeof transactions[number]);
      }
      return signed;
    },
  };
}

// ─── Inner component (uses wallet hooks) ──────────────────────────────────────
function SponsoredSplTransfer() {
  const { publicKey, signTransaction, connected, disconnect, wallet } = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();

  const [form, setForm] = useState<FormState>({
    solanaRpc:   DEFAULTS.solanaRpc,
    zerodevRpc:  DEFAULTS.zerodevRpc,
    mintAddress: DEFAULTS.mintAddress,
    amount:      DEFAULTS.amount,
    decimals:    DEFAULTS.decimals,
    recipients:  [...DEFAULTS.recipients],
  });

  const [status,        setStatus]        = useState<TransferStatus>("idle");
  const [logs,          setLogs]          = useState<LogEntry[]>([]);
  const [txSig,         setTxSig]         = useState<string>("");
  const [tokens,        setTokens]        = useState<TokenAccountInfo[]>([]);
  const [tokensLoading, setTokensLoading] = useState(false);
  const logEndRef = useRef<HTMLDivElement>(null);

  const addLog = useCallback((type: LogEntry["type"], text: string) => {
    setLogs((prev) => [...prev, { type, text }]);
    setTimeout(() => logEndRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
  }, []);

  useEffect(() => {
    if (!connected || !publicKey) { setTokens([]); return; }
    const fetchTokens = async () => {
      setTokensLoading(true);
      try {
        const resp = await connection.getParsedTokenAccountsByOwner(publicKey, {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          programId: { toBase58: () => TOKEN_PROGRAM, toString: () => TOKEN_PROGRAM } as any,
        });
        const nonZero: TokenAccountInfo[] = resp.value
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((item) => { const info = (item.account.data as any).parsed?.info; return {
            mint: (info?.mint as string) ?? "",
            tokenAmount: (info?.tokenAmount as TokenAccountInfo["tokenAmount"]) ?? { amount: "0", decimals: 0, uiAmount: 0 },
            tokenAccount: item.pubkey.toBase58(),
          }; })
          .filter((t) => t.mint && parseFloat(t.tokenAmount.amount) > 0);
        setTokens(nonZero);
      } catch (e) { console.error("Token fetch failed:", e); }
      finally { setTokensLoading(false); }
    };
    void fetchTokens();
  }, [connected, publicKey, connection]);

  const setField      = (key: keyof FormState, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const setRecipient  = (i: number, value: string) => setForm((f) => { const r = [...f.recipients]; r[i] = value; return { ...f, recipients: r }; });
  const addRecipient  = () => setForm((f) => ({ ...f, recipients: [...f.recipients, ""] }));
  const removeRecipient = (i: number) => setForm((f) => ({ ...f, recipients: f.recipients.filter((_, idx) => idx !== i) }));
  const selectToken   = (token: TokenAccountInfo) => setForm((f) => ({ ...f, mintAddress: token.mint, decimals: String(token.tokenAmount.decimals) }));

  const handleSend = async () => {
    if (!connected || !publicKey || !signTransaction) {
      addLog("error", "Please connect your wallet first.");
      return;
    }
    setLogs([]); setTxSig(""); setStatus("running");
    try {
      const MINT     = address(form.mintAddress.trim());
      const AMOUNT   = BigInt(Math.round(parseFloat(form.amount) * 10 ** parseInt(form.decimals, 10)));
      const DECIMALS = parseInt(form.decimals, 10);
      const validRecipients = form.recipients.map((r) => r.trim()).filter(Boolean).map(address);

      if (!form.zerodevRpc.trim())      throw new Error("ZeroDev RPC endpoint is required.");
      if (validRecipients.length === 0) throw new Error("Add at least one recipient.");

      const senderAddress  = address(publicKey.toBase58());
      addLog("step", "Wallet connected…");
      addLog("info",  `Sender: ${senderAddress}`);

      const walletSigner   = buildWalletSigner(senderAddress, signTransaction);
      const solanaRpc      = createSolanaRpc(mainnet(form.solanaRpc.trim()));
      const sponsorshipRpc = createSponsorshipRpc({ endpoint: form.zerodevRpc.trim() });

      addLog("step", "Fetching ZeroDev fee payer…");
      const feePayer       = await sponsorshipRpc.getFeePayer().send();
      const feePayerSigner = createNoopSigner(address(feePayer));
      addLog("info", `Fee payer: ${feePayer}`);

      addLog("step", "Fetching latest blockhash…");
      const { value: { blockhash: recentBlockhash, lastValidBlockHeight } } =
        await solanaRpc.getLatestBlockhash({ commitment: "finalized" }).send();

      const senderAta = await findAta(senderAddress, MINT);
      addLog("info", `Sender ATA: ${senderAta}`);

      const instructions: ReturnType<typeof buildCreateAtaIdempotentIx | typeof buildTransferCheckedIx>[] = [];
      for (const recipient of validRecipients) {
        const recipientAta = await findAta(recipient, MINT);
        addLog("step", `Recipient: ${recipient}`);
        addLog("info",  `  ATA: ${recipientAta}`);
        instructions.push(buildCreateAtaIdempotentIx(feePayerSigner.address, recipientAta, recipient, MINT));
        instructions.push(buildTransferCheckedIx(senderAta, MINT, recipientAta, walletSigner, AMOUNT, DECIMALS));
      }

addLog("step", "Building transaction message…");
const message = pipe(
  createTransactionMessage({ version: "legacy" }),
  (msg) => setTransactionMessageFeePayerSigner(feePayerSigner, msg),
  (msg) => appendTransactionMessageInstructions(instructions, msg),
  (msg) => setTransactionMessageLifetimeUsingBlockhash(
    { blockhash: recentBlockhash, lastValidBlockHeight },
    msg
  ),
);

addLog("step", "Requesting wallet signature…");

// External wallet approach (matches ZeroDev docs)
const unsignedTx = compileTransaction(message);
const encoded = new Uint8Array(getTransactionEncoder().encode(unsignedTx));

// Sign with Phantom/Solflare using @solana/web3.js VersionedTransaction
const versionedTx = VersionedTransaction.deserialize(encoded);
const signedTx = await signTransaction(versionedTx);
const signedBytes = (signedTx as VersionedTransaction).serialize();
const decoded = getTransactionDecoder().decode(signedBytes);

addLog("step", "Submitting to ZeroDev for sponsorship…");
const response = await sponsorTransaction(sponsorshipRpc, decoded);

      setTxSig(response.signature);
      addLog("success", "✅ Transfer sponsored & sent!");
      addLog("success", `Signature: ${response.signature}`);
      setStatus("success");
    } catch (err: unknown) {
      const msg =
        err instanceof SponsorshipError
          ? `Sponsorship failed (code ${err.code}): ${err.message}`
          : err instanceof Error ? err.message : String(err);
      addLog("error", `❌ ${msg}`);
      setStatus("error");
    }
  };

  // ─── Styles ────────────────────────────────────────────────────────────────
  const S: Record<string, React.CSSProperties> = {
    root:       { minHeight: "100vh", background: "#050810", color: "#e2e8f0", fontFamily: "'DM Mono','Fira Mono',monospace", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "40px 16px 80px" },
    card:       { width: "100%", maxWidth: 680, background: "linear-gradient(160deg,#0d1424 0%,#080d1a 100%)", border: "1px solid #1e2d4a", borderRadius: 20, overflow: "hidden", boxShadow: "0 0 60px rgba(99,179,237,.06),0 24px 48px rgba(0,0,0,.5)" },
    header:     { padding: "28px 32px 20px", borderBottom: "1px solid #1a2540", background: "linear-gradient(135deg,#0d1a30 0%,#0a1220 100%)" },
    headerTop:  { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 6 },
    headerLeft: { display: "flex", alignItems: "center", gap: 12 },
    badge:      { background: "linear-gradient(135deg,#9945ff,#14f195)", borderRadius: 8, width: 36, height: 36, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, flexShrink: 0 },
    title:      { margin: 0, fontSize: 22, fontWeight: 700, letterSpacing: "-0.3px", fontFamily: "'DM Mono',monospace", background: "linear-gradient(135deg,#63b3ed,#9945ff 50%,#14f195)", WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent" },
    subtitle:   { margin: 0, fontSize: 12, color: "#4a6080", letterSpacing: "0.08em", textTransform: "uppercase" },
    walletStatus: { display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: connected ? "#14f195" : "#4a6080", padding: "6px 12px", borderRadius: 8, background: connected ? "rgba(20,241,149,.08)" : "rgba(255,255,255,.04)", border: `1px solid ${connected ? "rgba(20,241,149,.2)" : "#1a2d4a"}` },
    dot:        { width: 6, height: 6, borderRadius: "50%", background: connected ? "#14f195" : "#4a6080", flexShrink: 0 },
    body:       { padding: "28px 32px" },
    walletSection: { marginBottom: 28, padding: 20, borderRadius: 14, background: "rgba(153,69,255,.04)", border: "1px solid rgba(153,69,255,.15)" },
    sectionLabel: { fontSize: 10, letterSpacing: "0.14em", textTransform: "uppercase", color: "#3a5a80", marginBottom: 10, fontWeight: 600 },
    tokenGrid:  { display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(180px,1fr))", gap: 8, marginTop: 12 },
    tokenCard:  { background: "#060c18", border: "1px solid #1a2d4a", borderRadius: 10, padding: "10px 12px", cursor: "pointer" },
    tokenCardActive: { border: "1px solid rgba(20,241,149,.5)", background: "rgba(20,241,149,.05)" },
    section:    { marginBottom: 24 },
    twoCol:     { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 },
    recipientRow: { display: "flex", gap: 8, marginBottom: 8, alignItems: "center" },
    removeBtn:  { background: "rgba(239,68,68,.08)", border: "1px solid rgba(239,68,68,.2)", borderRadius: 8, color: "#ef4444", cursor: "pointer", fontSize: 16, width: 36, height: 36, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
    addBtn:     { background: "rgba(20,241,149,.05)", border: "1px dashed rgba(20,241,149,.25)", borderRadius: 10, color: "#14f195", cursor: "pointer", fontSize: 12, padding: "9px 16px", width: "100%", fontFamily: "'DM Mono',monospace", letterSpacing: "0.05em", marginTop: 2 },
    sendBtn:    { width: "100%", padding: 15, borderRadius: 12, border: "none", background: "linear-gradient(135deg,#9945ff 0%,#14f195 100%)", color: "#050810", fontSize: 13, fontWeight: 700, fontFamily: "'DM Mono',monospace", letterSpacing: "0.08em", cursor: "pointer", marginTop: 8, textTransform: "uppercase" },
    logBox:     { background: "#030710", border: "1px solid #0f1d33", borderRadius: 12, padding: 16, marginTop: 24, maxHeight: 220, overflowY: "auto", fontFamily: "'DM Mono',monospace", fontSize: 11, lineHeight: 1.7 },
    divider:    { height: 1, background: "linear-gradient(90deg,transparent,#1a2d4a 30%,#1a2d4a 70%,transparent)", margin: "20px 0" },
    explorerBtn: { display: "inline-flex", alignItems: "center", gap: 8, marginTop: 16, padding: "10px 18px", borderRadius: 10, background: "rgba(20,241,149,.08)", border: "1px solid rgba(20,241,149,.3)", color: "#14f195", textDecoration: "none", fontSize: 11, fontFamily: "'DM Mono',monospace", letterSpacing: "0.06em" },
    connectBtn: { background: "linear-gradient(135deg,#9945ff,#14f195)", border: "none", borderRadius: 10, color: "#050810", fontFamily: "'DM Mono',monospace", fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", padding: "12px 24px", cursor: "pointer", textTransform: "uppercase" },
  };

  const logColor: Record<LogEntry["type"], React.CSSProperties> = {
    info: { color: "#5a8cc0" }, step: { color: "#9945ff" }, success: { color: "#14f195" }, error: { color: "#f87171" },
  };

  const isRunning = status === "running";
  const shortAddr = publicKey ? `${publicKey.toBase58().slice(0, 4)}…${publicKey.toBase58().slice(-4)}` : null;

  return (
    <div style={S.root}>
      <div style={S.card}>
        {/* Header */}
        <div style={S.header}>
          <div style={S.headerTop}>
            <div style={S.headerLeft}>
              <div style={S.badge}>⚡</div>
              <div>
                <h1 style={S.title}>Sponsored SPL Transfer</h1>
                <p style={S.subtitle}>ZeroDev · Gasless · Solana Mainnet</p>
              </div>
            </div>
            <div style={S.walletStatus}>
              <div style={S.dot} />
              {connected ? shortAddr : "Not connected"}
            </div>
          </div>
        </div>

        <div style={S.body}>
          {/* Wallet Section */}
          <div style={S.walletSection}>
            <div style={S.sectionLabel}>Sender Wallet</div>
            {!connected ? (
              <button style={S.connectBtn} onClick={() => setVisible(true)}>
                🔌 Connect Wallet
              </button>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "rgba(20,241,149,.06)", border: "1px solid rgba(20,241,149,.2)", borderRadius: 10, padding: "12px 16px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <div style={{ width: 8, height: 8, borderRadius: "50%", background: "#14f195", boxShadow: "0 0 6px #14f195" }} />
                    <div>
                      <div style={{ fontSize: 10, color: "#4a6080", marginBottom: 2, letterSpacing: "0.1em", textTransform: "uppercase" }}>
                        {wallet?.adapter.name ?? "Wallet"} Connected
                      </div>
                      <div style={{ fontFamily: "'DM Mono',monospace", fontSize: 11, color: "#14f195", letterSpacing: "0.04em" }}>
                        {publicKey!.toBase58()}
                      </div>
                    </div>
                  </div>
                  <button onClick={() => void disconnect()} style={{ background: "rgba(239,68,68,.1)", border: "1px solid rgba(239,68,68,.25)", borderRadius: 8, color: "#f87171", cursor: "pointer", fontSize: 11, fontFamily: "'DM Mono',monospace", padding: "5px 12px", letterSpacing: "0.06em" }}>
                    Disconnect
                  </button>
                </div>
                <button onClick={() => setVisible(true)} style={{ background: "none", border: "none", color: "#3a5a80", cursor: "pointer", fontSize: 11, fontFamily: "'DM Mono',monospace", textAlign: "left", padding: 0, letterSpacing: "0.06em", textDecoration: "underline" }}>
                  ↪ Change wallet
                </button>
              </div>
            )}
          </div>

          {/* Token Detection Panel */}
          {connected && (
            <div style={{ ...S.section, marginBottom: 28 }}>
              <div style={S.sectionLabel}>
                Detected SPL Tokens
                {tokensLoading && <span style={{ color: "#9945ff", marginLeft: 8 }}>scanning…</span>}
              </div>
              {!tokensLoading && tokens.length === 0 && (
                <div style={{ fontSize: 11, color: "#2a4060", padding: "8px 0" }}>No SPL token balances found in this wallet.</div>
              )}
              {tokens.length > 0 && (
                <>
                  <div style={{ fontSize: 10, color: "#2a4060", marginBottom: 8 }}>Click a token to pre-fill mint address &amp; decimals ↓</div>
                  <div style={S.tokenGrid}>
                    {tokens.map((t) => {
                      const isSelected = form.mintAddress === t.mint;
                      return (
                        <div key={t.tokenAccount} style={{ ...S.tokenCard, ...(isSelected ? S.tokenCardActive : {}) }} onClick={() => selectToken(t)}>
                          <div style={{ fontSize: 10, color: "#3a5a80", marginBottom: 4, letterSpacing: "0.08em" }}>{t.mint.slice(0, 6)}…{t.mint.slice(-4)}</div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: isSelected ? "#14f195" : "#b0c8e8" }}>{t.tokenAmount.uiAmount?.toLocaleString() ?? "—"}</div>
                          <div style={{ fontSize: 9, color: "#2a4060", marginTop: 2 }}>{t.tokenAmount.decimals} decimals</div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {/* RPC Endpoints */}
          <div style={S.section}>
            <div style={S.sectionLabel}>RPC Endpoints</div>
            <div style={{ marginBottom: 10 }}><InputField placeholder="Solana RPC URL" value={form.solanaRpc} onChange={(v) => setField("solanaRpc", v)} /></div>
            <InputField placeholder="ZeroDev Sponsorship RPC URL" value={form.zerodevRpc} onChange={(v) => setField("zerodevRpc", v)} />
          </div>

          <div style={S.divider} />

          {/* Token Config */}
          <div style={S.section}>
            <div style={S.sectionLabel}>Token Configuration</div>
            <div style={{ marginBottom: 10 }}><InputField placeholder="Mint address" value={form.mintAddress} onChange={(v) => setField("mintAddress", v)} /></div>
            <div style={S.twoCol}>
              <InputField placeholder="Amount (e.g. 1.0)" value={form.amount} onChange={(v) => setField("amount", v)} />
              <InputField placeholder="Decimals (e.g. 6)"  value={form.decimals}  onChange={(v) => setField("decimals", v)} />
            </div>
          </div>

          <div style={S.divider} />

          {/* Recipients */}
          <div style={S.section}>
            <div style={S.sectionLabel}>Recipients ({form.recipients.filter(Boolean).length} active)</div>
            {form.recipients.map((r, i) => (
              <div key={i} style={S.recipientRow}>
                <InputField placeholder={`Recipient wallet ${i + 1}`} value={r} onChange={(v) => setRecipient(i, v)} />
                {form.recipients.length > 1 && (
                  <button style={S.removeBtn} onClick={() => removeRecipient(i)}>×</button>
                )}
              </div>
            ))}
            <button style={S.addBtn} onClick={addRecipient}>+ Add Recipient</button>
          </div>

          {/* Send Button */}
          <button
            style={{ ...S.sendBtn, ...(isRunning || !connected ? { opacity: isRunning ? 0.45 : 0.3, cursor: "not-allowed" } : {}) }}
            onClick={() => void handleSend()}
            disabled={isRunning || !connected}
          >
            {!connected ? "🔌  Connect Wallet to Send" : isRunning ? "⏳  Broadcasting…" : "⚡  Send Sponsored Transfer"}
          </button>

          {/* Logs */}
          {logs.length > 0 && (
            <div style={S.logBox}>
              {logs.map((entry, i) => (
                <div key={i} style={logColor[entry.type]}>{entry.type === "step" ? "› " : "  "}{entry.text}</div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}

          {/* Explorer Link */}
          {txSig && (
            <div style={{ textAlign: "center" }}>
              <a href={`https://explorer.solana.com/tx/${txSig}`} target="_blank" rel="noreferrer" style={S.explorerBtn}>
                🔍 View on Solana Explorer ↗
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── InputField ────────────────────────────────────────────────────────────────
function InputField({ value, onChange, placeholder, type = "text", style = {} }: {
  value: string; onChange: (v: string) => void; placeholder?: string; type?: string; style?: React.CSSProperties;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <input
      type={type}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        width: "100%", background: "#060c18", border: `1px solid ${focused ? "#2a6ea6" : "#1a2d4a"}`,
        borderRadius: 10, padding: "11px 14px", color: "#b0c8e8", fontSize: 12,
        fontFamily: "'DM Mono','Fira Mono',monospace", outline: "none", boxSizing: "border-box",
        transition: "border-color .2s,box-shadow .2s", boxShadow: focused ? "0 0 0 3px rgba(42,110,166,.15)" : "none",
        ...style,
      }}
    />
  );
}

// ─── Root export — providers live here now ────────────────────────────────────
export default function App() {
  const wallets = useMemo(
    () => [
      new PhantomWalletAdapter(),
      new SolflareWalletAdapter(),
      new CoinbaseWalletAdapter(),
      new TorusWalletAdapter(),
    ],
    [],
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