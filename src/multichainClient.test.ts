import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMockTransport, mockScope, mockSession } from '../tests/mocks';
import { getMultichainClient } from './multichainClient';
import { getExternallyConnectableTransport } from './transports/externallyConnectableTransport';
import { TransportTimeoutError } from './types/errors';
import type { Transport } from './types/transport';

const mockTransport = getMockTransport();
describe('getMultichainClient', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should create a client with all required methods', async () => {
    const client = getMultichainClient({ transport: mockTransport });

    expect(client).toBeDefined();
    expect(client.createSession).toBeDefined();
    expect(client.getSession).toBeDefined();
    expect(client.revokeSession).toBeDefined();
    expect(client.invokeMethod).toBeDefined();
  });

  it('should create a session successfully', async () => {
    const client = getMultichainClient({ transport: mockTransport });
    const params = { optionalScopes: mockScope };
    const result = await client.createSession(params);

    expect(result).toEqual(mockSession);
    // First call from initialization
    expect(mockTransport.request).toHaveBeenNthCalledWith(1, { method: 'wallet_getSession' }, { timeout: 1_000 });
    // Second call is the createSession request including options object
    expect(mockTransport.request).toHaveBeenNthCalledWith(
      2,
      {
        method: 'wallet_createSession',
        params,
      },
      { timeout: undefined },
    );
  });

  it('should get session successfully', async () => {
    const client = getMultichainClient({ transport: mockTransport });
    const result = await client.getSession();

    expect(result).toEqual(mockSession);
    // First call from initialization with warmupTimeout
    expect(mockTransport.request).toHaveBeenNthCalledWith(1, { method: 'wallet_getSession' }, { timeout: 1_000 });
    // Second call from explicit getSession()
    expect(mockTransport.request).toHaveBeenNthCalledWith(
      2,
      { method: 'wallet_getSession', params: undefined },
      { timeout: undefined },
    );
  });

  describe('revokeSession', () => {
    it('should revoke session successfully', async () => {
      const client = getMultichainClient({ transport: mockTransport });
      await client.revokeSession({});

      expect(mockTransport.request).toHaveBeenNthCalledWith(
        2,
        { method: 'wallet_revokeSession', params: {} },
        { timeout: undefined },
      );
    });

    it('should disconnect transport after revoking session', async () => {
      const client = getMultichainClient({ transport: mockTransport });
      await client.revokeSession({});

      expect(mockTransport.disconnect).toHaveBeenCalled();
    });
  });

  it('should invoke methods successfully', async () => {
    const client = getMultichainClient({ transport: mockTransport });

    // Test signAndSendTransaction
    const signAndSendResult = await client.invokeMethod({
      scope: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpK',
      request: {
        method: 'signAndSendTransaction',
        params: {
          account: { address: 'mock-address' },
          transaction: 'mock-transaction',
          scope: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpK',
        },
      },
    });
    expect(signAndSendResult).toEqual({ signature: 'mock-signature' });
    expect(mockTransport.request).toHaveBeenNthCalledWith(1, { method: 'wallet_getSession' }, { timeout: 1_000 });
    expect(mockTransport.request).toHaveBeenNthCalledWith(
      2,
      {
        method: 'wallet_invokeMethod',
        params: {
          scope: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpK',
          request: {
            method: 'signAndSendTransaction',
            params: {
              account: { address: 'mock-address' },
              transaction: 'mock-transaction',
              scope: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpK',
            },
          },
        },
      },
      { timeout: undefined },
    );

    // Test signMessage
    const signMessageResult = await client.invokeMethod({
      scope: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpK',
      request: {
        method: 'signMessage',
        params: {
          account: { address: 'mock-address' },
          message: 'mock-message',
        },
      },
    });
    expect(signMessageResult).toEqual({
      signature: 'mock-signature',
      signedMessage: 'mock-signed-message',
      signatureType: 'ed25519',
    });
  });

  it('should ensure transport is connected before making requests', async () => {
    const mockConnect = vi.fn(() => Promise.resolve());
    const mockIsConnected = vi.fn(() => false);
    const transport = {
      ...mockTransport,
      connect: mockConnect,
      isConnected: mockIsConnected,
    };

    const client = getMultichainClient({ transport });
    await client.getSession();

    expect(mockIsConnected).toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalled();
  });

  it('should timeout if transport is too slow', async () => {
    const slowTransport: Transport = {
      ...mockTransport,
      request: vi.fn(() => {
        throw new TransportTimeoutError();
      }) as Transport['request'],
      connect: vi.fn(() => Promise.resolve()),
      isConnected: vi.fn(() => false),
    };
    const client = getMultichainClient({ transport: slowTransport });
    await expect(client.getSession()).rejects.toThrow('Transport request timed out');
  });

  describe('initialization failures', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('should retry initialization on the next call after the warmup request fails', async () => {
      vi.useFakeTimers();
      let warmupShouldFail = true;
      const request = vi.fn(async (requestData: { method: string }, options?: { timeout?: number }) => {
        if (warmupShouldFail && options?.timeout !== undefined) {
          throw new TransportTimeoutError();
        }
        return mockTransport.request(requestData);
      }) as Transport['request'];
      const transport: Transport = { ...mockTransport, request };
      const client = getMultichainClient({ transport });

      const firstAttempt = expect(client.getSession()).rejects.toThrow('Transport request timed out');
      await vi.runAllTimersAsync();
      await firstAttempt;

      warmupShouldFail = false;
      await expect(client.getSession()).resolves.toEqual(mockSession);
    });

    it('should retry connecting on the next call after the transport fails to connect', async () => {
      const connect = vi
        .fn<Transport['connect']>()
        .mockRejectedValueOnce(new Error('Connection failed'))
        .mockResolvedValue(undefined);
      const transport: Transport = { ...mockTransport, connect, isConnected: vi.fn(() => false) };
      const client = getMultichainClient({ transport });

      await expect(client.getSession()).rejects.toThrow('Connection failed');
      await expect(client.getSession()).resolves.toEqual(mockSession);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it('should share a single pending initialization between concurrent callers', async () => {
      const client = getMultichainClient({ transport: mockTransport });

      await Promise.all([client.getSession(), client.getSession(), client.getSession()]);

      const warmupCalls = vi
        .mocked(mockTransport.request)
        .mock.calls.filter(([, options]) => (options as { timeout?: number } | undefined)?.timeout === 1_000);
      expect(warmupCalls).toHaveLength(1);
    });
  });

  describe('reconnection after the Chrome port drops', () => {
    const connect = vi.fn();
    let ports: ReturnType<typeof createPort>[];

    // A port that answers every request with the mock session
    function createPort() {
      const messageListeners: ((message: unknown) => void)[] = [];
      const disconnectListeners: (() => void)[] = [];
      const emit = (data: unknown) => {
        for (const listener of messageListeners) {
          listener({ data });
        }
      };
      return {
        onMessage: { addListener: (listener: (message: unknown) => void) => messageListeners.push(listener) },
        onDisconnect: { addListener: (listener: () => void) => disconnectListeners.push(listener) },
        postMessage: vi.fn(({ data }: { data: { id: number; method: string } }) => {
          queueMicrotask(() => emit({ id: data.id, jsonrpc: '2.0', result: mockSession }));
        }),
        disconnect: vi.fn(),
        emit,
        drop: () => {
          for (const listener of disconnectListeners) {
            listener();
          }
        },
      };
    }

    beforeEach(() => {
      ports = [];
      connect.mockImplementation(() => {
        const port = createPort();
        ports.push(port);
        return port;
      });
      vi.stubGlobal('chrome', { runtime: { connect } });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should share one reconnect and warmup between concurrent callers', async () => {
      const client = getMultichainClient({ transport: getExternallyConnectableTransport({ extensionId: 'test-id' }) });
      await client.getSession();
      ports[0]?.drop();

      await expect(Promise.all([client.getSession(), client.getSession()])).resolves.toEqual([
        mockSession,
        mockSession,
      ]);
      expect(connect).toHaveBeenCalledTimes(2);
      // One warmup and the two getSession() calls
      expect(ports[1]?.postMessage).toHaveBeenCalledTimes(3);

      // The new connection is reused
      await client.getSession();
      expect(connect).toHaveBeenCalledTimes(2);
      expect(ports[1]?.postMessage).toHaveBeenCalledTimes(4);
    });

    it('should retry on the next call if the port drops again while reconnecting', async () => {
      const client = getMultichainClient({ transport: getExternallyConnectableTransport({ extensionId: 'test-id' }) });
      await client.getSession();
      ports[0]?.drop();

      const reconnecting = client.getSession();
      ports[1]?.drop();
      await expect(reconnecting).rejects.toThrow('Failed to connect to MetaMask');

      await expect(client.getSession()).resolves.toEqual(mockSession);
      expect(connect).toHaveBeenCalledTimes(3);
    });

    it('should keep notification listeners after reconnecting', async () => {
      const client = getMultichainClient({ transport: getExternallyConnectableTransport({ extensionId: 'test-id' }) });
      const onNotification = vi.fn();
      client.onNotification(onNotification);
      await client.getSession();
      ports[0]?.drop();
      await client.getSession();

      const notification = { method: 'wallet_sessionChanged', params: mockSession };
      ports[1]?.emit(notification);
      expect(onNotification).toHaveBeenCalledTimes(1);
      expect(onNotification).toHaveBeenCalledWith(notification);
    });
  });
});
