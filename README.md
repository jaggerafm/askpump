# askpump

A small site for Pump coins that needs nothing but a Phantom wallet:

- **Create coin**: launch on the Pump bonding curve with an optional dev buy in the same transaction.
  Choose the liquidity pair (SOL, USDC or a custom token), whether creator rewards go to you or to
  the coin's holders, and mayhem mode.
- **Creator rewards**: see how much the wallet has earned in creator fees and claim it.
- **Reclaim rent**: close the wallet's empty token accounts and get their rent back.

Unofficial; not affiliated with pump.fun.

## Setup

1. Give it somewhere to store coin images, in `.env.local`. Either a Pinata JWT (`PINATA_JWT=`,
   created at <https://app.pinata.cloud/developers/api-keys> with the **Files: Write** scope), which
   pins the image and metadata to public IPFS; or, on a server with a public address, `MEDIA_DIR=`
   (a directory to keep the files in) plus `PUBLIC_URL=` (the site's address), which serves them
   from the site itself at `/m/<name>`. Without either, the Create tab is switched off.
2. Recommended: set `RPC_URL` in `.env.local` to your own mainnet RPC (Helius, QuickNode, …). The
   default public endpoint is rate limited and slow to land transactions.
3. Run it:

   ```
   npm install
   npm run dev
   ```

   Open <http://localhost:3000>.

## How a launch works

1. The image and a metadata JSON are pinned to IPFS (`/api/metadata`).
2. The browser generates the coin's mint keypair. The server builds an unsigned transaction with the
   official [`@pump-fun/pump-sdk`](https://www.npmjs.com/package/@pump-fun/pump-sdk)
   (`/api/create-tx`): `create_v2`, and with a dev buy, your token account plus
   `buy_exact_quote_in_v3`. One transaction, so nobody can buy between the create and your buy.
3. The server dry-runs it and reports the reason if it would fail.
4. Phantom signs, the mint keypair signs, and the transaction is sent through `/api/rpc`.

No private key ever reaches the server. `/api/rpc` forwards only the four RPC methods the page needs,
so the RPC URL and any key in it stay server-side.

### Launch options

| Option               | What it does                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| Pair: SOL            | The default. The dev buy is paid in SOL.                                                           |
| Pair: USDC           | The coin is priced and traded in USDC. The dev buy is paid in USDC; rent and fees still in SOL.    |
| Pair: Custom         | A token Pump lists (wrapped BTC/ETH, tokenized stocks, …) or another pump coin, by address.        |
| Rewards to: Creator  | Creator fees go to your wallet.                                                                    |
| Rewards to: Holders  | Creator fees go to the coin's holders, paid out by Pump. Permanent; you receive none.              |
| Mayhem mode          | An AI agent trades the coin for 24 hours. Doubles the supply to 2 billion. SOL and USDC pairs only. |

Sharing creator rewards between several wallets is not set up here.

## Creator rewards

Creator fees collect in four places: your creator vault on the Pump program, your vault on PumpSwap
(for graduated coins), and, since Pump's v3 trades, on each coin's bonding curve and pool until
someone "sweeps" them into those vaults. The tab adds all four up, and **Claim rewards** sweeps and
collects, in one transaction when it fits. Fees in USDC or another pair token are claimed alongside.

The wallet's coins are found by searching the Pump program's accounts for its address. If your RPC
refuses that search, only coins launched from this browser are checked for unswept fees (the page
says so); the vault balances are always complete.

## Reclaim rent

Lists the wallet's token accounts (both token programs) that hold nothing and closes them, about 25
per transaction and up to 200 per round, with one Phantom approval per round. Accounts with a
balance, frozen accounts and accounts holding withheld transfer fees are left alone.

Claim and close transactions are simulated on the server before you are asked to sign, so one that
cannot succeed is reported on the page instead of failing in the wallet.

## Checking it against mainnet without spending anything

```
npm run simulate
```

This builds the same launch transactions the site does (SOL, USDC and a listed-token pair, with and
without holders and mayhem mode, longest names) and simulates them on mainnet without signatures,
comparing the quoted dev buy with what the simulation delivers. Run it after upgrading
`@pump-fun/pump-sdk`: the Pump program changes often, and this is the quickest way to see whether
the instructions still match it. On the public RPC it takes a few minutes because of rate limits.

## Settings (`.env.local`)

| Variable           | Default                               | Purpose                                         |
| ------------------ | ------------------------------------- | ----------------------------------------------- |
| `PINATA_JWT`       | none                                  | IPFS pinning for image + metadata               |
| `MEDIA_DIR`        | none                                  | Keep image + metadata on this server instead    |
| `PUBLIC_URL`       | none                                  | The site's address, for links to `MEDIA_DIR`    |
| `RPC_URL`          | `https://api.mainnet-beta.solana.com` | Solana mainnet RPC                              |
| `PRIORITY_FEE_SOL` | `0.0005`                              | Priority fee per launch; claims and closes pay a fifth of it |

## Things to know

- A launch costs a little under 0.01 SOL in rent and fees on top of the dev buy (0.006 to 0.008 in
  simulation); about 0.011 with mayhem mode, and up to 0.013 for a USDC coin with mayhem mode.
- Coin addresses are random; they do not end in `pump` like coins made on pump.fun itself.
- The transaction is close to Solana's 1232-byte limit. If the name, ticker and metadata link are
  long enough to push it over, the priority fee is dropped to make room (`lib/pump.ts`). With a
  custom listed token there is rarely room for one at all, so those launches can be slower to land.
- A coin paired with another pump coin can only be created without a dev buy: the buy does not fit
  in the same transaction.
- The public RPC rate-limits hard. The rewards and rent tabs make several calls each; with your own
  `RPC_URL` they load in a second or two.
- The public copy runs at <https://askpump.com/>; see `deploy/README.md` for how it is hosted and
  deployed. A public copy spends your Pinata and RPC quota for every visitor. `lib/limit.ts` and the
  nginx config limit each visitor and refuse requests from other websites, but there is no login.

## License

MIT. See `LICENSE`.
