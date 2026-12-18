import {
  rpc,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { networkPassphrase } from "./horizon";

const sorobanUrl = process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";

export const sorobanRpc = new rpc.Server(sorobanUrl);

// ───────────────────────────── Simulate (read-only contract call)

export async function simulateContractCall(opts: {
  readerAccount: string;
  contractId: string;
  fn: string;
  args: xdr.ScVal[];
}) {
  const contract = new Contract(opts.contractId);
  const account = await sorobanRpc.getAccount(opts.readerAccount);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(contract.call(opts.fn, ...opts.args))
    .setTimeout(30)
    .build();

  const sim = await sorobanRpc.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`);
  }
  if (!sim.result?.retval) {
    throw new Error("Simulation returned no value");
  }
  return scValToNative(sim.result.retval);
}

// ───────────────────────────── Events (for indexer)

export type ContractEvent = {
  ledger: number;
  timestamp: string;
  contractId: string;
  topics: unknown[];
  value: unknown;
  type: string;
};

export type ContractEventsPage = {
  events: ContractEvent[];
  cursor?: string;
  latestLedger?: number;
};

export async function getContractEventsPage(opts: {
  contractId: string;
  fromLedger: number;
  limit?: number;
  cursor?: string;
}): Promise<ContractEventsPage> {
  const filters = [
    {
      type: "contract" as const,
      contractIds: [opts.contractId],
    },
  ];
  const limit = opts.limit ?? 100;
  const res = await sorobanRpc.getEvents(
    opts.cursor
      ? { cursor: opts.cursor, filters, limit }
      : { startLedger: opts.fromLedger, filters, limit },
  );
  return {
    events: res.events.map((e: any) => ({
      ledger: e.ledger,
      timestamp: e.ledgerClosedAt,
      contractId: e.contractId,
      topics: e.topic.map((t: any) => scValToNative(t)),
      value: scValToNative(e.value),
      type: e.type,
    })),
    cursor: res.cursor || undefined,
    latestLedger: res.latestLedger,
  };
}

export async function getContractEvents(opts: {
  contractId: string;
  fromLedger: number;
  limit?: number;
}) {
  const { events } = await getContractEventsPage(opts);
  return events;
}

// ───────────────────────────── Health

export async function pingSoroban(): Promise<boolean> {
  try {
    await sorobanRpc.getHealth();
    return true;
  } catch {
    return false;
  }
}

export async function getLatestLedger(): Promise<number> {
  const r = await sorobanRpc.getLatestLedger();
  return r.sequence;
}
