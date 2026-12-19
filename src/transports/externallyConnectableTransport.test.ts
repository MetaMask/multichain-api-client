import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MockPort, mockSession } from '../../tests/mocks';
import * as metamaskHelper from '../helpers/metamask';
import * as utils from '../helpers/utils';
import { TransportError } from '../types/errors';
import { getExternallyConnectableTransport } from './externallyConnectableTransport';

const testExtensionId = 'metamask-extension-id';

const mockChrome = {
  runtime: {
    connect: vi.fn(),
  },
};

// @ts-ignore - Mocking chrome global
global.chrome = mockChrome;

describe('ExternallyConnectableTransport', () => {
  let transport: ReturnType<typeof getExternallyConnectableTransport>;
  let messageHandler: (msg: any) => void;
  let disconnectHandler: () => void;
  const MOCK_INITIAL_REQUEST_ID = 1000;

  let mockPort: MockPort;
  beforeEach(() => {
    vi.clearAllMocks();

    // Mock getUniqueId() to return sequential values starting from MOCK_INITIAL_REQUEST_ID
    let requestIdCounter = MOCK_INITIAL_REQUEST_ID;
    vi.spyOn(utils, 'getUniqueId').mockImplementation(() => {
      return requestIdCounter++;
    });

    // Setup mock port
    mockPort = {
      postMessage: vi.fn(),
      onMessage: {
        addListener: vi.fn((handler: (msg: any) => void) => {
          messageHandler = handler;
        }),
      },
      onDisconnect: {
        addListener: vi.fn((handler: () => void) => {
          disconnectHandler = handler;
        }),
      },
      disconnect: vi.fn(),
    };

    // Setup chrome.runtime.connect mock
    mockChrome.runtime.connect.mockReturnValue(mockPort);

    // Create transport instance
    transport = getExternallyConnectableTransport({ extensionId: testExtensionId });
  });

  afterEach(async () => {
    await transport.disconnect();
  });

  it('should fetch extension id when not provided', async () => {
    const detectSpy = vi.spyOn(metamaskHelper, 'detectMetamaskExtensionId').mockResolvedValue(testExtensionId);

    const newTransport = getExternallyConnectableTransport({});
    await newTransport.connect();

    expect(detectSpy).toHaveBeenCalled();
    expect(mockChrome.runtime.connect).toHaveBeenCalledWith(testExtensionId);

    detectSpy.mockRestore();
  });

  it('should connect successfully', async () => {
    await transport.connect();
    expect(mockChrome.runtime.connect).toHaveBeenCalledWith(testExtensionId);
    expect(mockPort.onMessage.addListener).toHaveBeenCalled();
    expect(mockPort.onDisconnect.addListener).toHaveBeenCalled();
  });

  it('shares one port across concurrent connections', async () => {
    await Promise.all([transport.connect(), transport.connect()]);
    expect(mockChrome.runtime.connect).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for extension detection on disconnect', async () => {
    vi.useFakeTimers();
    const removeEventListener = vi.fn();
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener, postMessage: vi.fn() });
    vi.stubGlobal('location', { origin: 'http://localhost' });
    try {
      const client = getExternallyConnectableTransport();
      const onError = vi.fn();
      client.connect().catch(onError);
      await client.disconnect();
      await vi.advanceTimersByTimeAsync(0);

      expect(onError).toHaveBeenCalledWith(expect.any(TransportError));
      expect(removeEventListener).toHaveBeenCalledWith('message', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
      expect(mockChrome.runtime.connect).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('ignores a detected extension ID if disconnected before opening the port', async () => {
    const detect = vi
      .spyOn(metamaskHelper, 'detectMetamaskExtensionId')
      .mockResolvedValueOnce('old-id')
      .mockResolvedValueOnce(testExtensionId);
    try {
      const client = getExternallyConnectableTransport();
      const first = client.connect();
      await client.disconnect();
      await expect(first).rejects.toBeInstanceOf(TransportError);
      await client.connect();

      expect(mockChrome.runtime.connect).toHaveBeenCalledTimes(1);
      expect(mockChrome.runtime.connect).toHaveBeenCalledWith(testExtensionId);
      await client.disconnect();
    } finally {
      detect.mockRestore();
    }
  });

  it('closes a port still connecting without interrupting a new connection', async () => {
    const first = transport.connect();
    await transport.disconnect();
    const nextPort = { ...mockPort, disconnect: vi.fn() };
    mockChrome.runtime.connect.mockReturnValueOnce(nextPort);
    const next = transport.connect();

    await expect(first).rejects.toBeInstanceOf(TransportError);
    await Promise.all([next, transport.connect()]);
    expect(mockPort.disconnect).toHaveBeenCalledTimes(1);
    expect(nextPort.disconnect).not.toHaveBeenCalled();
    expect(mockChrome.runtime.connect).toHaveBeenCalledTimes(2);
    expect(transport.isConnected()).toBe(true);
  });

  it('keeps pending requests on the active port when connect is called again', async () => {
    await transport.connect();
    const reply = messageHandler;
    const response = transport.request({ method: 'wallet_getSession' }, { timeout: 1000 });
    mockChrome.runtime.connect.mockReturnValue({ ...mockPort });

    await transport.connect();
    reply({ data: { id: MOCK_INITIAL_REQUEST_ID, result: mockSession } });

    await expect(response).resolves.toMatchObject({ result: mockSession });
    expect(mockChrome.runtime.connect).toHaveBeenCalledTimes(1);
  });

  it('should handle requests and responses', async () => {
    await transport.connect();
    const requestPromise = transport.request({
      method: 'wallet_getSession',
    });

    // Simulate response
    messageHandler({
      type: 'caip-348',
      data: {
        id: MOCK_INITIAL_REQUEST_ID,
        jsonrpc: '2.0',
        result: mockSession,
      },
    });

    const response = await requestPromise;
    expect(response.result).toEqual(mockSession);
    expect(mockPort.postMessage).toHaveBeenCalledWith({
      type: 'caip-348',
      data: {
        id: MOCK_INITIAL_REQUEST_ID,
        jsonrpc: '2.0',
        method: 'wallet_getSession',
      },
    });
  });

  it('should handle notifications', async () => {
    await transport.connect();

    const notificationCallback = vi.fn();
    transport.onNotification(notificationCallback);
    messageHandler!({
      data: {
        id: null,
        method: 'accountsChanged',
        params: ['0x123'],
      },
    });

    expect(notificationCallback).toHaveBeenCalledWith({
      id: null,
      method: 'accountsChanged',
      params: ['0x123'],
    });
  });

  it('should handle disconnection', async () => {
    await transport.connect();
    disconnectHandler();

    expect(transport.isConnected()).toBe(false);
  });

  it.each(['local', 'remote'])('rejects all pending requests on a %s disconnect', async (source) => {
    await transport.connect();
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      transport.request({ method: 'wallet_getSession' }).catch(onError);
      transport.request({ method: 'wallet_getSession' }, { timeout: 1000 }).catch(onError);

      if (source === 'remote') {
        disconnectHandler();
      } else {
        await transport.disconnect();
      }
      await vi.advanceTimersByTimeAsync(0);

      expect(onError).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledWith(expect.any(TransportError));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores late messages and disconnects from a previous port', async () => {
    await transport.connect();
    const oldMessage = messageHandler;
    const oldDisconnect = disconnectHandler;
    await transport.disconnect();
    mockChrome.runtime.connect.mockReturnValueOnce({ ...mockPort });
    await transport.connect();

    const response = transport.request({ method: 'wallet_getSession' });
    oldMessage({ data: { id: MOCK_INITIAL_REQUEST_ID, result: 'stale' } });
    oldDisconnect();
    messageHandler({ data: { id: MOCK_INITIAL_REQUEST_ID, result: mockSession } });

    expect(transport.isConnected()).toBe(true);
    await expect(response).resolves.toMatchObject({ result: mockSession });
  });

  it('should throw error when making request while disconnected', async () => {
    await expect(() => transport.request({ method: 'wallet_getSession' })).rejects.toThrow(
      new TransportError('Chrome port not connected'),
    );
  });

  it('should handle connection errors', async () => {
    mockChrome.runtime.connect.mockImplementation(() => {
      throw new Error('Connection failed');
    });

    const error = await transport.connect().catch((e) => e);
    expect(error).toBeInstanceOf(TransportError);
    expect(error.message).toBe('Failed to connect to MetaMask');
  });

  it('should timeout if no response is received', async () => {
    await transport.connect();
    // On ne simule pas de réponse, la promesse doit timeout
    await expect(transport.request({ method: 'wallet_getSession' }, { timeout: 10 })).rejects.toThrow(
      'Transport request timed out',
    );
    await expect(transport.request({ method: 'wallet_getSession' }, { timeout: 10 })).rejects.toThrow(TransportError);
  });

  it('should cleanup pending request after timeout allowing subsequent requests', async () => {
    await transport.connect();
    await expect(transport.request({ method: 'wallet_getSession' }, { timeout: 10 })).rejects.toThrow(
      'Transport request timed out',
    );

    // Second request should work (id MOCK_INITIAL_REQUEST_ID + 1)
    const secondPromise = transport.request({ method: 'wallet_getSession' });

    messageHandler({
      type: 'caip-348',
      data: {
        id: MOCK_INITIAL_REQUEST_ID + 1,
        jsonrpc: '2.0',
        result: mockSession,
      },
    });

    const response = await secondPromise;
    expect(response).toEqual({ id: MOCK_INITIAL_REQUEST_ID + 1, jsonrpc: '2.0', result: mockSession });
  });

  it('should expose warmupTimeout when provided', () => {
    const transportWithWarmup = getExternallyConnectableTransport({
      extensionId: testExtensionId,
      warmupTimeout: 500,
    });
    expect(transportWithWarmup.warmupTimeout).toBe(500);
  });

  it('should have default warmupTimeout of 200ms when not provided', () => {
    expect(transport.warmupTimeout).toBe(200);
  });

  it('should support -1 as warmupTimeout to disable timeout', () => {
    const transportWithNoTimeout = getExternallyConnectableTransport({
      extensionId: testExtensionId,
      warmupTimeout: -1,
    });
    expect(transportWithNoTimeout.warmupTimeout).toBe(-1);
  });
});
