import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

type CertRow = {
  id: string;
  status: 'active' | 'retired';
  owner: string;
};

const dbState: { certificates: CertRow[] } = {
  certificates: [],
};

const txLog: string[] = [];

const mockTransaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
  txLog.push('BEGIN');
  const snapshot = JSON.parse(JSON.stringify(dbState));
  try {
    const result = await fn({});
    txLog.push('COMMIT');
    return result;
  } catch (err) {
    dbState.certificates = snapshot.certificates;
    txLog.push('ROLLBACK');
    throw err;
  }
});

const mockUpdateCertificateStatus = vi.fn(
  async (id: string, status: 'retired') => {
    const cert = dbState.certificates.find((c) => c.id === id);
    if (!cert) {
      throw new Error(`Certificate ${id} not found`);
    }
    if (cert.status === 'retired') {
      throw new Error(`Certificate ${id} is already retired`);
    }
    cert.status = status;
    return cert;
  },
);

const mockBurnOnChain = vi.fn(async (_id: string) => {
  return { txHash: `tx-${_id}` };
});

vi.mock('@/lib/db', () => ({
  db: {
    transaction: mockTransaction,
  },
}));

vi.mock('@/lib/certificates', () => ({
  updateCertificateStatus: mockUpdateCertificateStatus,
}));

vi.mock('@/lib/soroban', () => ({
  burnCertificate: mockBurnOnChain,
}));

// Import the route handler after mocks are registered.
import { POST } from './route';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/certificates/retire/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/certificates/retire/bulk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txLog.length = 0;
    dbState.certificates = [
      { id: 'cert-1', status: 'active', owner: 'owner-a' },
      { id: 'cert-2', status: 'active', owner: 'owner-b' },
      { id: 'cert-3', status: 'active', owner: 'owner-c' },
    ];
  });

  describe('rollback scenario', () => {
    it('rolls back the entire batch when one retirement fails', async () => {
      // Make the second certificate fail inside the transaction.
      mockUpdateCertificateStatus.mockImplementation(
        async (id: string, status: 'retired') => {
          if (id === 'cert-2') {
            throw new Error('Simulated DB failure for cert-2');
          }
          const cert = dbState.certificates.find((c) => c.id === id);
          if (!cert) throw new Error(`Certificate ${id} not found`);
          cert.status = status;
          return cert;
        },
      );

      const res = await POST(
        makeRequest({ certificateIds: ['cert-1', 'cert-2', 'cert-3'] }),
      );

      const json = await res.json();

      // Response reports full failure.
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(json.status).toBe('failed');
      expect(json.succeeded).toEqual([]);
      expect(json.failed).toHaveLength(3);
      expect(json.failed.map((f: { id: string }) => f.id)).toEqual([
        'cert-1',
        'cert-2',
        'cert-3',
      ]);

      // Transaction was rolled back.
      expect(txLog).toContain('BEGIN');
      expect(txLog).toContain('ROLLBACK');
      expect(txLog).not.toContain('COMMIT');

      // No certificate is left retired.
      for (const cert of dbState.certificates) {
        expect(cert.status).toBe('active');
      }

      // No Soroban burn calls were issued.
      expect(mockBurnOnChain).not.toHaveBeenCalled();
    });

    it('does not issue burns when the transaction throws', async () => {
      mockUpdateCertificateStatus.mockImplementation(async () => {
        throw new Error('DB connection lost');
      });

      const res = await POST(
        makeRequest({ certificateIds: ['cert-1', 'cert-2'] }),
      );

      const json = await res.json();

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(json.status).toBe('failed');
      expect(mockBurnOnChain).not.toHaveBeenCalled();
      expect(txLog).toContain('ROLLBACK');
      expect(txLog).not.toContain('COMMIT');
    });
  });

  describe('full-success scenario', () => {
    it('commits the transaction and issues burns only after commit', async () => {
      const callOrder: string[] = [];

      mockTransaction.mockImplementationOnce(
        async (fn: (tx: unknown) => Promise<unknown>) => {
          callOrder.push('BEGIN');
          const snapshot = JSON.parse(JSON.stringify(dbState));
          try {
            const result = await fn({});
            callOrder.push('COMMIT');
            return result;
          } catch (err) {
            dbState.certificates = snapshot.certificates;
            callOrder.push('ROLLBACK');
            throw err;
          }
        },
      );

      mockBurnOnChain.mockImplementation(async (id: string) => {
        callOrder.push(`BURN:${id}`);
        return { txHash: `tx-${id}` };
      });

      const res = await POST(
        makeRequest({ certificateIds: ['cert-1', 'cert-2', 'cert-3'] }),
      );

      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.status).toBe('success');
      expect(json.succeeded).toHaveLength(3);
      expect(json.failed).toEqual([]);

      // All certificates are retired.
      for (const cert of dbState.certificates) {
        expect(cert.status).toBe('retired');
      }

      // Burns were issued for every certificate.
      expect(mockBurnOnChain).toHaveBeenCalledTimes(3);
      expect(mockBurnOnChain).toHaveBeenCalledWith('cert-1');
      expect(mockBurnOnChain).toHaveBeenCalledWith('cert-2');
      expect(mockBurnOnChain).toHaveBeenCalledWith('cert-3');

      // Commit happened before any burn call.
      const commitIndex = callOrder.indexOf('COMMIT');
      const firstBurnIndex = callOrder.findIndex((c) => c.startsWith('BURN:'));
      expect(commitIndex).toBeGreaterThanOrEqual(0);
      expect(firstBurnIndex).toBeGreaterThan(commitIndex);
    });
  });
});