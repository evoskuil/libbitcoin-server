import type { SocketReply } from '@/lib/api/request-pool';
import type { WalletEntry, WalletLedger } from '@/lib/wallet';

const TXID = /^[0-9a-f]{64}$/u;

/** The native target that claims a faucet payment to the address. */
export function faucetTarget(address: string): string {
  return `/v1/faucet/${encodeURIComponent(address)}?format=json`;
}

/** Claim a faucet payment to the address, the id of the paying tx. */
export async function claimFaucet(
  address: string,
  ask: (target: string) => Promise<SocketReply>
): Promise<string> {
  const reply = await ask(faucetTarget(address));
  const text = typeof reply === 'string' ? reply.trim() : '';
  const txid = text.replace(/^"|"$/gu, '');
  if (!TXID.test(txid)) throw new Error(text || 'Invalid response from the faucet.');
  return txid;
}

/** A claim paid to this browser: the paying tx, the address paid and when (ms). */
export interface PaidClaim {
  txid: string;
  address: string;
  time: number;
}

const CLAIMS_KEY = 'libbitcoinNativeFaucetClaims';
const CLAIMS_KEPT = 10;

function browserStorage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function isPaidClaim(value: unknown): value is PaidClaim {
  const { txid, address, time } = (value ?? {}) as Record<string, unknown>;
  return typeof txid === 'string' && TXID.test(txid) && typeof address === 'string' && typeof time === 'number';
}

/** The claims a faucet paid to this browser, the latest first. */
export function loadClaims(faucet: string, storage: Storage | null = browserStorage()): PaidClaim[] {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(`${CLAIMS_KEY}.${faucet}`) ?? '[]');
    return Array.isArray(saved) ? saved.filter(isPaidClaim).slice(0, CLAIMS_KEPT) : [];
  } catch {
    return [];
  }
}

/** The claims of this browser with one more, kept for the next visit. */
export function saveClaim(faucet: string, claim: PaidClaim, storage: Storage | null = browserStorage()): PaidClaim[] {
  const claims = [claim, ...loadClaims(faucet, storage)].slice(0, CLAIMS_KEPT);
  try {
    storage?.setItem(`${CLAIMS_KEY}.${faucet}`, JSON.stringify(claims));
  } catch {
    // The claims are a convenience, the faucet pays without them.
  }
  return claims;
}

/** When (ms) the cooldown of the latest claim ends, if the faucet has one. */
export function cooldownEnd(claims: readonly PaidClaim[], cooldownMinutes?: number): number | undefined {
  if (!cooldownMinutes || claims.length === 0) return undefined;
  return Math.max(...claims.map((claim) => claim.time)) + cooldownMinutes * 60_000;
}

/** A span of milliseconds as minutes and seconds. */
export function formatCountdown(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;
}

/** What a tx is to the faucet: a payment of a claim, a block reward or a deposit. */
export type FaucetKind = 'paid' | 'mined' | 'deposit';

/** A tx that spends coins of the faucet pays a claim, as only the faucet holds its key. */
export function faucetKind({ tx }: WalletEntry): FaucetKind {
  return tx.inputs.length > 0 ? 'paid' : tx.coinbase ? 'mined' : 'deposit';
}

const DAY_SECONDS = 86_400;

/** The payments of the faucet and the satoshis they took (fees included), in
 * all and within the day to a time (seconds), when it last paid, and the
 * satoshis it received. */
export interface FaucetTotals {
  payments: number;
  paid: number;
  dayPayments: number;
  dayPaid: number;
  latest: number | null;
  received: number;
}

// Whether a tx of an account spends its coins, which only a payment does.
function pays(ledger: WalletLedger, tx: number): boolean {
  return ledger.txs.inStarts[tx + 1] > ledger.txs.inStarts[tx];
}

export function faucetTotals(ledger: WalletLedger, now: number): FaucetTotals {
  const { txs } = ledger;
  const totals: FaucetTotals = { payments: 0, paid: 0, dayPayments: 0, dayPaid: 0, latest: null, received: 0 };
  for (let row = 0; row < ledger.length; row++) {
    const tx = ledger.txAt(row);
    if (!pays(ledger, tx)) {
      totals.received += txs.amounts[tx];
      continue;
    }
    const time = txs.times[tx];
    totals.payments++;
    totals.paid -= txs.amounts[tx];
    if (time > 0 && time > (totals.latest ?? 0)) totals.latest = time;
    if (time > now - DAY_SECONDS) {
      totals.dayPayments++;
      totals.dayPaid -= txs.amounts[tx];
    }
  }
  return totals;
}

/** The latest txs of the faucet that pay claims, or those that fund it. */
export function faucetEntries(ledger: WalletLedger, paid: boolean, limit: number): WalletEntry[] {
  const entries: WalletEntry[] = [];
  for (let row = 0; row < ledger.length && entries.length < limit; row++)
    if (pays(ledger, ledger.txAt(row)) === paid) entries.push(ledger.entry(row));
  return entries;
}
