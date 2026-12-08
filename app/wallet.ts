// Browser-side helpers shared by every tab: Phantom, signing and sending.
import { Connection, SendTransactionError, VersionedTransaction } from "@solana/web3.js";

export const LAMPORTS_PER_SOL = 1_000_000_000;

export type PhantomProvider = {
  isPhantom?: boolean;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toString(): string } }>;
  disconnect(): Promise<void>;
  signTransaction<T>(transaction: T): Promise<T>;
  signAllTransactions<T>(transactions: T[]): Promise<T[]>;
  on(event: string, handler: (argument: unknown) => void): void;
  removeListener?(event: string, handler: (argument: unknown) => void): void;
};

export function getPhantom(): PhantomProvider | null {
  const scope = window as unknown as {
    phantom?: { solana?: PhantomProvider };
    solana?: PhantomProvider;
  };
  const provider = scope.phantom?.solana ?? scope.solana;
  return provider?.isPhantom ? provider : null;
}

/** What every tab needs to know about the connected wallet. */
export type WalletState = {
  address: string | null;
  /** SOL balance, or null while unknown. */
  balance: number | null;
  hasPhantom: boolean;
  connection: Connection | null;
  connect(): Promise<string | null>;
  refreshBalance(): Promise<void>;
};

export const byteLength = (text: string) => new TextEncoder().encode(text).length;
export const shorten = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const base64ToBytes = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** Base units ("1500000") as a decimal number string ("1.5"), trimmed to `places`. */
export function formatUnits(raw: string, decimals: number, places = 4): string {
  const negative = raw.startsWith("-");
  const digits = (negative ? raw.slice(1) : raw).padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals > 0 ? digits.slice(-decimals).slice(0, places).replace(/0+$/, "") : "";
  const text = `${Number(whole).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
  return negative ? `-${text}` : text;
}

/** Base units as an exact decimal string with no grouping, e.g. for an input or an API amount. */
export function toDecimal(raw: string, decimals: number): string {
  const digits = raw.padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals > 0 ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return `${BigInt(whole)}${fraction ? `.${fraction}` : ""}`;
}

export function errorMessage(error: unknown): string {
  if (error instanceof SendTransactionError) {
    // The RPC simulates before broadcasting; a failure here means nothing was sent.
    const reason = [...(error.logs ?? [])].reverse().find((line) => /error|failed|insufficient/i.test(line));
    return `Solana rejected the transaction, nothing was sent: ${error.transactionError.message}${reason ? ` (${reason})` : ""}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/user rejected|rejected the request/i.test(message)) return "Cancelled in Phantom. Nothing was sent.";
  return message;
}

export async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? `Request failed (${response.status})`);
  return body as T;
}

/** The chain gave a definite answer: the transaction did not go through. */
export class TransactionFailed extends Error {}

/**
 * Polls instead of subscribing: the RPC is reached through an HTTP proxy,
 * which has no websocket. RPC hiccups (rate limits, timeouts) are retried, and
 * only a definite on-chain answer is reported as a failure: once a
 * transaction has been broadcast, "could not check" must never read as "did
 * not happen", or a retry could do the same thing twice.
 */
export async function waitForConfirmation(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number,
) {
  const deadline = Date.now() + 150_000;
  let expired = false;
  while (Date.now() < deadline) {
    try {
      const { value } = await connection.getSignatureStatuses([signature]);
      const status = value[0];
      if (status?.err) {
        throw new TransactionFailed(
          `The transaction failed on-chain (${JSON.stringify(status.err)}). Nothing changed; only the network fee was charged.`,
        );
      }
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
        return;
      }
      // Still unseen one poll after its blockhash expired: it can no longer land.
      if (expired) {
        throw new TransactionFailed("The transaction expired before it was confirmed. Nothing changed; try again.");
      }
      expired = (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight;
    } catch (error) {
      if (error instanceof TransactionFailed) throw error;
    }
    await sleep(1500);
  }
  throw new Error(
    `Could not confirm the transaction in time. It may still have gone through: look up ${signature} on solscan.io before trying again.`,
  );
}

export type SendStage = "signing" | "sending" | "confirming";

/**
 * Has Phantom sign the given unsigned transactions (one prompt for all of
 * them), sends them all, then waits for each to confirm. The transactions
 * must not depend on each other. Returns the signatures; if some could not be
 * sent or failed, the rest are still seen through before the error is thrown.
 */
export async function signAndSend(
  provider: PhantomProvider,
  connection: Connection,
  transactions: string[],
  lastValidBlockHeight: number,
  onStage: (stage: SendStage) => void,
): Promise<string[]> {
  const unsigned = transactions.map((text) => VersionedTransaction.deserialize(base64ToBytes(text)));
  onStage("signing");
  const signed =
    unsigned.length === 1
      ? [await provider.signTransaction(unsigned[0])]
      : await provider.signAllTransactions(unsigned);

  let firstError: unknown;
  const signatures: string[] = [];
  onStage("sending");
  for (const transaction of signed) {
    try {
      signatures.push(await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 5 }));
    } catch (error) {
      firstError ??= error;
    }
  }
  onStage("confirming");
  for (const signature of signatures) {
    try {
      await waitForConfirmation(connection, signature, lastValidBlockHeight);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
  return signatures;
}

// ---- coins launched from this browser ---------------------------------------

export type LaunchedCoin = { mint: string; name: string; symbol: string; at: number };

const coinsKey = (wallet: string) => `askpump.coins.${wallet}`;

export function loadCoins(wallet: string): LaunchedCoin[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(coinsKey(wallet)) ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function rememberCoin(wallet: string, coin: LaunchedCoin) {
  try {
    const coins = [coin, ...loadCoins(wallet).filter((entry) => entry.mint !== coin.mint)].slice(0, 200);
    window.localStorage.setItem(coinsKey(wallet), JSON.stringify(coins));
  } catch {
    // Storage is unavailable (private window): the coin still exists on-chain.
  }
}
