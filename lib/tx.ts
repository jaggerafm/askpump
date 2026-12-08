// Server-side only: the Solana plumbing every transaction builder shares.
// Nothing here ever holds a private key; transactions leave unsigned.
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import { pumpIdl } from "@pump-fun/pump-sdk";

export const RPC_URL =
  process.env.RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

export const MAX_TRANSACTION_BYTES = 1232;
/** Without an explicit limit the runtime grants 200k CU per instruction. */
export const DEFAULT_CU_PER_INSTRUCTION = 200_000;
const MAX_CU_PER_TRANSACTION = 1_400_000;

let connection: Connection | undefined;
export function getConnection(): Connection {
  connection ??= new Connection(RPC_URL, "confirmed");
  return connection;
}

/** Priority fee for a launch, in lamports (PRIORITY_FEE_SOL, default 0.0005). */
export function priorityFeeLamports(): number {
  const sol = Number(process.env.PRIORITY_FEE_SOL ?? "0.0005");
  return Number.isFinite(sol) && sol > 0 ? Math.round(sol * 1e9) : 0;
}

/**
 * Priority fee per claim / close transaction. These are not a race, so they
 * pay a fifth of what a launch pays.
 */
export const maintenanceFeeLamports = () => Math.round(priorityFeeLamports() / 5);

export const priceInstruction = (feeLamports: number, cuLimit: number) =>
  ComputeBudgetProgram.setComputeUnitPrice({
    microLamports: Math.floor((feeLamports * 1_000_000) / cuLimit),
  });

export function compile(
  payer: PublicKey,
  blockhash: string,
  instructions: TransactionInstruction[],
): VersionedTransaction {
  return new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message(),
  );
}

/** Wire size, or Infinity when it does not even serialize. */
export function sizeOf(transaction: VersionedTransaction): number {
  try {
    return transaction.serialize().length;
  } catch {
    return Infinity;
  }
}

export const toBase64 = (transaction: VersionedTransaction) =>
  Buffer.from(transaction.serialize()).toString("base64");

/** Parses a decimal string ("0.25") into base units without float rounding. */
export function parseAmount(input: string, decimals: number, unit = "tokens"): BN {
  const text = input.trim();
  if (!/^\d*\.?\d*$/.test(text) || !/\d/.test(text)) {
    throw new InputError(`Enter the amount as a number of ${unit}`);
  }
  const [whole = "", fraction = ""] = text.split(".");
  if (fraction.length > decimals) {
    throw new InputError(`${unit} has at most ${decimals} decimal places`);
  }
  return new BN((whole || "0") + fraction.padEnd(decimals, "0"));
}

const PROGRAM_ERRORS = new Map<number, string>(
  ((pumpIdl as { errors?: { code: number; name: string; msg?: string }[] }).errors ?? []).map(
    (entry) => [entry.code, entry.msg || entry.name],
  ),
);

/** A readable reason for a failed simulation. */
export function describeFailure(err: unknown, logs: string[] | null | undefined): string {
  const lines = logs ?? [];
  const anchor = [...lines].reverse().find((line) => /Error Message:/.test(line));
  if (anchor) return anchor.replace(/^.*Error Message:\s*/, "").trim();
  if (lines.some((line) => /insufficient lamports|insufficient funds/i.test(line))) {
    return "The wallet does not hold enough to pay for this";
  }
  const custom = (err as { InstructionError?: [number, { Custom?: number } | string] })
    ?.InstructionError?.[1];
  if (custom && typeof custom === "object" && typeof custom.Custom === "number") {
    return PROGRAM_ERRORS.get(custom.Custom) ?? `Program error ${custom.Custom}`;
  }
  const last = [...lines].reverse().find((line) => /failed|error/i.test(line));
  return last ?? JSON.stringify(err);
}

export type Simulation =
  | { ok: true; units: number }
  | { ok: false; reason: string; logs: string[] };

/** Runs the transaction against current chain state. Nothing is sent. */
export async function simulate(transaction: VersionedTransaction): Promise<Simulation> {
  const { value } = await getConnection().simulateTransaction(transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
  });
  if (value.err) {
    return { ok: false, reason: describeFailure(value.err, value.logs), logs: value.logs ?? [] };
  }
  return { ok: true, units: value.unitsConsumed ?? 0 };
}

/**
 * Packs instruction groups into as few transactions as fit, never splitting a
 * group, each with room left for the two compute-budget instructions that
 * `withBudget` adds.
 */
export function pack(
  payer: PublicKey,
  blockhash: string,
  groups: TransactionInstruction[][],
): TransactionInstruction[][] {
  const fits = (instructions: TransactionInstruction[]) =>
    sizeOf(compile(payer, blockhash, [...budgetPlaceholder(), ...instructions])) <=
    MAX_TRANSACTION_BYTES;

  const batches: TransactionInstruction[][] = [];
  let current: TransactionInstruction[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    if (current.length > 0 && !fits([...current, ...group])) {
      batches.push(current);
      current = [];
    }
    if (!fits([...current, ...group])) {
      throw new InputError("One step of this is too large to fit in a single transaction");
    }
    current = [...current, ...group];
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const budgetPlaceholder = () => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_CU_PER_TRANSACTION }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
];

/**
 * Simulates `instructions`, then returns them as a transaction with a compute
 * limit sized to what the simulation used and a price that adds up to
 * `feeLamports`. Throws with the reason when the simulation fails, so nobody
 * is asked to sign a transaction that cannot succeed.
 */
export async function withBudget(
  payer: PublicKey,
  blockhash: string,
  instructions: TransactionInstruction[],
  feeLamports: number,
): Promise<VersionedTransaction> {
  const result = await simulate(compile(payer, blockhash, [...budgetPlaceholder(), ...instructions]));
  if (!result.ok) throw new InputError(`This would fail on Solana: ${result.reason}`);
  const limit = Math.min(MAX_CU_PER_TRANSACTION, Math.ceil(result.units * 1.2) + 20_000);
  return compile(payer, blockhash, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: limit }),
    priceInstruction(feeLamports, limit),
    ...instructions,
  ]);
}

/** A problem with what the user asked for, as opposed to an RPC failure. */
export class InputError extends Error {}

export function parsePublicKey(text: unknown, what: string): PublicKey {
  try {
    return new PublicKey(String(text ?? "").trim());
  } catch {
    throw new InputError(`Invalid ${what} address`);
  }
}

/** Up to `limit` addresses from a comma-separated list; anything invalid is dropped. */
export function parsePublicKeys(text: unknown, limit = 200): PublicKey[] {
  const keys: PublicKey[] = [];
  for (const part of String(text ?? "").split(",")) {
    if (keys.length >= limit) break;
    try {
      if (part.trim()) keys.push(new PublicKey(part.trim()));
    } catch {
      // Not an address: ignore it.
    }
  }
  return keys;
}

/** The JSON error response for a failed route: 400 for bad input, 502 otherwise. */
export function failure(error: unknown, context: string): Response {
  if (error instanceof InputError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  console.error(`${context} failed`, error);
  const message = error instanceof Error ? error.message : "";
  const rateLimited = /429|too many requests/i.test(message);
  return Response.json(
    {
      error: rateLimited
        ? "The Solana RPC is rate limiting requests. Wait a few seconds and try again, or set your own RPC_URL in .env.local."
        : message || "Could not reach the Solana RPC",
    },
    { status: 502 },
  );
}
