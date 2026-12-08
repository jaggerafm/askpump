// Server-side only: finds the wallet's empty token accounts and builds the
// transactions that close them. Every token account holds about 0.002 SOL of
// rent; closing an empty one returns that SOL to the wallet.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
  getTransferFeeAmount,
  unpackAccount,
} from "@solana/spl-token";
import { InputError, getConnection, maintenanceFeeLamports, pack, toBase64, withBudget } from "./tx";

/** At most this many transactions per round, so one Phantom prompt stays readable. */
const MAX_TRANSACTIONS_PER_ROUND = 8;

type EmptyAccount = { address: PublicKey; programId: PublicKey; lamports: number };

/**
 * Token accounts of `wallet` that hold nothing and can be closed by it.
 * Skipped: accounts with a balance, frozen accounts, accounts someone else
 * may close, and Token-2022 accounts still holding withheld transfer fees
 * (the token program refuses to close those).
 */
async function findEmptyAccounts(wallet: PublicKey): Promise<EmptyAccount[]> {
  const connection = getConnection();
  const found: EmptyAccount[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const { value } = await connection.getTokenAccountsByOwner(wallet, { programId });
    for (const { pubkey, account } of value) {
      let token;
      try {
        token = unpackAccount(pubkey, account, programId);
      } catch {
        continue;
      }
      if (token.amount !== 0n || token.isFrozen || !token.isInitialized) continue;
      if (token.closeAuthority && !token.closeAuthority.equals(wallet)) continue;
      if (!token.owner.equals(wallet)) continue;
      if (programId.equals(TOKEN_2022_PROGRAM_ID)) {
        const withheld = getTransferFeeAmount(token)?.withheldAmount ?? 0n;
        if (withheld !== 0n) continue;
      }
      found.push({ address: pubkey, programId, lamports: account.lamports });
    }
  }
  return found;
}

export type RentSummary = {
  /** Empty token accounts that can be closed. */
  accounts: number;
  /** SOL they hold in total, in lamports. */
  lamports: number;
};

export async function getReclaimableRent(wallet: PublicKey): Promise<RentSummary> {
  const accounts = await findEmptyAccounts(wallet);
  return {
    accounts: accounts.length,
    lamports: accounts.reduce((sum, account) => sum + account.lamports, 0),
  };
}

export type ClosePlan = {
  /** Unsigned transactions, base64. They are independent of each other. */
  transactions: string[];
  lastValidBlockHeight: number;
  /** Accounts these transactions close, and the SOL that comes back. */
  accounts: number;
  lamports: number;
  /** Empty accounts left for another round. */
  remaining: number;
};

/** Builds the transactions that close the wallet's empty token accounts. */
export async function buildClose(wallet: PublicKey): Promise<ClosePlan> {
  const connection = getConnection();
  const accounts = await findEmptyAccounts(wallet);
  if (accounts.length === 0) throw new InputError("This wallet has no empty token accounts to close");

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const instructionOf = new Map<TransactionInstruction, EmptyAccount>();
  const groups = accounts.map((account) => {
    const instruction = createCloseAccountInstruction(account.address, wallet, wallet, [], account.programId);
    instructionOf.set(instruction, account);
    return [instruction];
  });
  const batches = pack(wallet, blockhash, groups).slice(0, MAX_TRANSACTIONS_PER_ROUND);

  const fee = maintenanceFeeLamports();
  const transactions: string[] = [];
  let closed = 0;
  let lamports = 0;
  for (const batch of batches) {
    transactions.push(toBase64(await withBudget(wallet, blockhash, batch, fee)));
    for (const instruction of batch) {
      closed++;
      lamports += instructionOf.get(instruction)!.lamports;
    }
  }
  return { transactions, lastValidBlockHeight, accounts: closed, lamports, remaining: accounts.length - closed };
}
