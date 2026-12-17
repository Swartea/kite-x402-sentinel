import { describe, expect, it } from 'vitest';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import { parseAndAuditChallenge } from '../src/protocol/challenge.js';

function encodeHeader(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

describe('x402 PAYMENT-REQUIRED challenge parser & auditor', () => {
  const testnetAsset = KITE_NETWORKS['eip155:2368'].settlementAsset;

  it('parses and approves a valid Kite Testnet x402 v2 challenge', () => {
    const header = encodeHeader({
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:2368',
          asset: testnetAsset.address,
          maxAmountRequired: '5000000000000000',
          payTo: '0x2222222222222222222222222222222222222222',
          maxTimeoutSeconds: 120,
          extra: { name: testnetAsset.eip712Name, version: testnetAsset.eip712Version },
        },
      ],
    });

    const result = parseAndAuditChallenge(header, {
      expectedNetwork: 'eip155:2368',
      expectedPriceUsd: '0.005',
    });

    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
    expect(result.challenge?.accepts[0]?.amountUsd).toBe('0.005');
  });

  it('flags mismatched price, wrong asset, and wrong EIP-712 domain name', () => {
    const header = encodeHeader({
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:2368',
          asset: '0x9999999999999999999999999999999999999999',
          maxAmountRequired: '9000000000000000',
          payTo: '0x2222222222222222222222222222222222222222',
          maxTimeoutSeconds: 60,
          extra: { name: 'WrongToken', version: '1' },
        },
      ],
    });

    const result = parseAndAuditChallenge(header, {
      expectedNetwork: 'eip155:2368',
      expectedPriceUsd: '0.005',
    });

    expect(result.valid).toBe(false);
    const codes = result.issues.map((i) => i.code);
    expect(codes).toContain('UNEXPECTED_ASSET');
    expect(codes).toContain('PRICE_MISMATCH');
    expect(codes).toContain('EIP712_NAME_MISMATCH');
  });

  it('rejects invalid base64 or empty header', () => {
    expect(parseAndAuditChallenge('').valid).toBe(false);
    expect(parseAndAuditChallenge('!!!not-base64!!!').valid).toBe(false);
  });
});
