import fs from 'node:fs';
import path from 'node:path';
import type { Hex } from 'viem';
import type { KiteNetworkId } from '../kite/networks.js';

export interface SpendRecord {
  timestampMs: number;
  network: KiteNetworkId;
  amountAtomic: bigint;
  nonce: Hex;
}

export interface SpendStore {
  getRecords(cutoffTimestampMs: number): SpendRecord[];
  hasNonce(network: KiteNetworkId, nonce: Hex): boolean;
  recordSpend(record: SpendRecord, cutoffTimestampMs: number): void;
}

const MAX_STORED_NONCES = 10_000;

/**
 * Default process-local in-memory spend and nonce store.
 */
export class MemorySpendStore implements SpendStore {
  private readonly history: SpendRecord[] = [];
  private readonly usedNonces = new Set<string>();

  private prune(cutoffTimestampMs: number): void {
    while (this.history.length > 0 && this.history[0]!.timestampMs < cutoffTimestampMs) {
      this.history.shift();
    }
  }

  public getRecords(cutoffTimestampMs: number): SpendRecord[] {
    this.prune(cutoffTimestampMs);
    return this.history.map((entry) => ({ ...entry }));
  }

  public hasNonce(network: KiteNetworkId, nonce: Hex): boolean {
    return this.usedNonces.has(`${network}:${nonce.toLowerCase()}`);
  }

  public recordSpend(record: SpendRecord, cutoffTimestampMs: number): void {
    this.prune(cutoffTimestampMs);
    this.usedNonces.add(`${record.network}:${record.nonce.toLowerCase()}`);
    this.history.push({ ...record });
  }
}

interface SerializedSpendState {
  version: 1;
  records: Array<{
    timestampMs: number;
    network: KiteNetworkId;
    amountAtomic: string;
    nonce: Hex;
  }>;
  usedNonces: string[];
}

/**
 * JSON-backed persistent spend & nonce store for cross-process Agent budget enforcement.
 * Uses atomic temp-file + rename writes and restricts file permissions to 0o600.
 */
export class FileSpendStore implements SpendStore {
  constructor(private readonly filePath: string) {
    if (!filePath || filePath.trim().length === 0) {
      throw new Error('FileSpendStore requires a non-empty filePath');
    }
  }

  private loadState(): SerializedSpendState {
    if (!fs.existsSync(this.filePath)) {
      return { version: 1, records: [], usedNonces: [] };
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) {
      return { version: 1, records: [], usedNonces: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Corrupted spend state file "${this.filePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as Record<string, unknown>).version !== 1 ||
      !Array.isArray((parsed as Record<string, unknown>).records) ||
      !Array.isArray((parsed as Record<string, unknown>).usedNonces)
    ) {
      throw new Error(`Unsupported or invalid spend state schema in "${this.filePath}"`);
    }
    return parsed as SerializedSpendState;
  }

  private saveState(state: SerializedSpendState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }

  public getRecords(cutoffTimestampMs: number): SpendRecord[] {
    const state = this.loadState();
    return state.records
      .filter((entry) => entry.timestampMs >= cutoffTimestampMs)
      .map((entry) => ({
        timestampMs: entry.timestampMs,
        network: entry.network,
        amountAtomic: BigInt(entry.amountAtomic),
        nonce: entry.nonce,
      }));
  }

  public hasNonce(network: KiteNetworkId, nonce: Hex): boolean {
    const state = this.loadState();
    const key = `${network}:${nonce.toLowerCase()}`;
    return state.usedNonces.includes(key);
  }

  public recordSpend(record: SpendRecord, cutoffTimestampMs: number): void {
    const state = this.loadState();
    const freshRecords = state.records.filter((entry) => entry.timestampMs >= cutoffTimestampMs);
    freshRecords.push({
      timestampMs: record.timestampMs,
      network: record.network,
      amountAtomic: record.amountAtomic.toString(),
      nonce: record.nonce,
    });
    const nonceKey = `${record.network}:${record.nonce.toLowerCase()}`;
    const usedNonces = state.usedNonces.includes(nonceKey)
      ? state.usedNonces
      : [...state.usedNonces, nonceKey].slice(-MAX_STORED_NONCES);

    this.saveState({
      version: 1,
      records: freshRecords,
      usedNonces,
    });
  }
}
