import type { Address, Hex } from 'viem';
import type { KiteNetworkId } from '../kite/networks.js';

export interface GatekeeperSettlementOutcome {
  status: 'settled' | 'accepted' | 'pending' | 'failed';
  txHash?: Hex;
  errorReason?: string;
}

export function buildPaymentResponsePayload(options: {
  network: KiteNetworkId;
  payer: Address;
  payTo: Address;
  status?: 'settled' | 'accepted' | 'pending' | 'failed';
  txHash?: Hex;
  errorReason?: string;
}) {
  const status = options.status ?? 'accepted';
  return {
    success: status !== 'failed',
    status,
    network: options.network,
    payer: options.payer,
    payTo: options.payTo,
    ...(options.txHash ? { transaction: options.txHash } : {}),
    ...(options.errorReason ? { errorReason: options.errorReason } : {}),
  };
}
