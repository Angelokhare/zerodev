import "dotenv/config";
import bs58 from "bs58";

import {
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
  createSignerFromKeyPair,
  createKeyPairFromBytes,
  getProgramDerivedAddress,
} from "@solana/kit";

import {
  createSponsorshipRpc,
  sponsorTransaction,
  SponsorshipError,
} from "@zerodev/solana-sponsorship-sdk";

// ─── Program Addresses ────────────────────────────────────────────────────────

// ✅ Standard SPL Token program — pump.fun tokens are NOT Token-2022
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM   = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJe1bsT");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

const READONLY        = 0;
const WRITABLE        = 1;
const READONLY_SIGNER = 2;
const WRITABLE_SIGNER = 3;

// ─── Config ───────────────────────────────────────────────────────────────────

const MINT     = address(process.env.MINT_ADDRESS);
const AMOUNT   = BigInt(process.env.TRANSFER_AMOUNT);
const DECIMALS = Number(process.env.TOKEN_DECIMALS);

const RECIPIENTS = [
  process.env.RECIPIENT_WALLET_1,
  process.env.RECIPIENT_WALLET_2,
].map(address);

// ─── Clients ──────────────────────────────────────────────────────────────────

const solanaRpc      = createSolanaRpc(mainnet(process.env.SOLANA_RPC));
const sponsorshipRpc = createSponsorshipRpc({ endpoint: process.env.ZERODEV_RPC });

// ─── ATA Derivation ───────────────────────────────────────────────────────────
// Seeds: [owner, token_program, mint]

async function findAta(owner, mint) {
  const [ataAddress] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [
      bs58.decode(owner),
      bs58.decode(TOKEN_PROGRAM),
      bs58.decode(mint),
    ],
  });
  return ataAddress;
}

// ─── Instruction Builders ─────────────────────────────────────────────────────

function buildCreateAtaIdempotentIx(payerAddress, ataAddress, ownerAddress, mintAddress) {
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
    data: new Uint8Array([1]), // CreateIdempotent
  };
}

// SPL Token: TransferChecked (discriminator = 12)
function buildTransferCheckedIx(source, mint, destination, authoritySigner, amount, decimals) {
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

// ─── Signer ───────────────────────────────────────────────────────────────────

async function loadSenderSigner() {
  const secretBytes = bs58.decode(process.env.SENDER_PRIVATE_KEY);
  const keyPair = await createKeyPairFromBytes(secretBytes);
  return createSignerFromKeyPair(keyPair);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function sponsoredSplTransfer() {
  console.log("🔄 Loading sender signer...");
  const senderSigner = await loadSenderSigner();
  console.log("Sender       :", senderSigner.address);
  console.log("Mint         :", MINT);
  console.log("Amount (raw) :", AMOUNT.toString(), `(= 1 token at ${DECIMALS} decimals)`);

  const feePayer = await sponsorshipRpc.getFeePayer().send();
  console.log("Fee payer    :", feePayer);
  const feePayerSigner = createNoopSigner(address(feePayer));

  const {
    value: { blockhash: recentBlockhash, lastValidBlockHeight },
  } = await solanaRpc.getLatestBlockhash({ commitment: "finalized" }).send();

  const senderAta = await findAta(senderSigner.address, MINT);
  console.log("Sender ATA   :", senderAta);

  const instructions = [];
  for (const recipient of RECIPIENTS) {
    const recipientAta = await findAta(recipient, MINT);
    console.log(`\nRecipient    : ${recipient}`);
    console.log(`  ATA        : ${recipientAta}`);

    instructions.push(
      buildCreateAtaIdempotentIx(feePayerSigner.address, recipientAta, recipient, MINT)
    );
    instructions.push(
      buildTransferCheckedIx(senderAta, MINT, recipientAta, senderSigner, AMOUNT, DECIMALS)
    );
  }

  const message = pipe(
    createTransactionMessage({ version: "legacy" }),
    (msg) => setTransactionMessageFeePayerSigner(feePayerSigner, msg),
    (msg) => appendTransactionMessageInstructions(instructions, msg),
    (msg) => setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: recentBlockhash, lastValidBlockHeight },
      msg
    )
  );

  const signedMessage = await partiallySignTransactionMessageWithSigners(message);

  console.log("\n📡 Submitting to ZeroDev for sponsorship...");
  try {
    const response = await sponsorTransaction(sponsorshipRpc, signedMessage);
    console.log("✅ Transfer sponsored and sent!");
    console.log(`🔍 Explorer: https://explorer.solana.com/tx/${response.signature}`);
    return response.signature;
  } catch (err) {
    if (err instanceof SponsorshipError) {
      console.error(`❌ Sponsorship failed (code ${err.code}): ${err.message}`);
    }
    throw err;
  }
}

sponsoredSplTransfer().catch(console.error);