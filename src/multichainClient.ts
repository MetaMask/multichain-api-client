import { withRetry } from './helpers/utils';
import { MultichainApiError } from './types/errors';
import type {
  CreateSessionParams,
  InvokeMethodParams,
  MultichainApiClient,
  MultichainApiMethod,
  MultichainApiParams,
  MultichainApiReturn,
  RevokeSessionParams,
} from './types/multichainApi';
import type { DefaultRpcApi, MethodName, MethodReturn, RpcApi, Scope } from './types/scopes';
import type { SessionData } from './types/session';
import type { Transport, TransportRequest, TransportResponse } from './types/transport';

/**
 * Creates a Multichain API client with the specified transport
 *
 * @param options - Configuration options for the client
 * @param options.transport - The transport layer to use for communication with the wallet
 * @param options.requestTimeout - Maximum delay before aborting each request attempt
 * @returns A promise that resolves to a MultichainApiClient instance
 *
 * @example
 * ```typescript
 * const client = getMultichainClient({
 *   transport: getDefaultTransport()
 * });
 *
 * // Create a session with optional scopes
 * const session = await client.createSession({
 *   optionalScopes: { 'eip155:1': { methods: ['eth_sendTransaction'] } }
 * });
 *
 * // Invoke a method
 * const result = await client.invokeMethod({
 *   scope: 'eip155:1',
 *   request: {
 *     method: 'eth_sendTransaction',
 *     params: { to: '0x1234...', value: '0x0' }
 *   }
 * });
 * ```
 */
export function getMultichainClient<T extends RpcApi = DefaultRpcApi>({
  transport,
}: {
  transport: Transport;
}): MultichainApiClient<T> {
  let initializationPromise: Promise<void> | undefined = undefined;
  let isInitialized = false;
  let connectionPromise: Promise<void> | undefined = undefined;

  async function ensureConnected() {
    if (transport.isConnected()) {
      return;
    }

    if (!connectionPromise) {
      const promise = transport.connect().finally(() => {
        // Only share the promise while connecting, so the next call can retry a failure or reconnect after a drop
        if (connectionPromise === promise) {
          connectionPromise = undefined;
        }
      });
      connectionPromise = promise;
    }
    await connectionPromise;
  }

  async function ensureInitialized() {
    // The transport can drop after a successful initialization (e.g. the Chrome port closes), so start over.
    // A pending initialization is kept: it is already connecting.
    if (isInitialized && !transport.isConnected()) {
      isInitialized = false;
      initializationPromise = undefined;
    }

    if (initializationPromise) {
      return await initializationPromise;
    }

    const promise = (async () => {
      await ensureConnected();

      // Use withRetry to handle the case where the Multichain API requests don't resolve on page load (cf. https://github.com/MetaMask/metamask-mobile/issues/16550)
      await withRetry(() =>
        transport.request({ method: 'wallet_getSession' }, { timeout: transport.warmupTimeout ?? 1_000 }),
      );
    })()
      .then(() => {
        if (initializationPromise === promise) {
          isInitialized = true;
        }
      })
      .catch((error) => {
        // Clear the cached promise so the next call can retry, unless it was already replaced (e.g. by revokeSession)
        if (initializationPromise === promise) {
          initializationPromise = undefined;
        }
        throw error;
      });
    initializationPromise = promise;

    return await initializationPromise;
  }

  // Try to connect to the transport on client creation to reduce latency when first used.
  // Errors are ignored here: a failed attempt is retried and surfaced by the first request.
  ensureConnected().catch(() => undefined);

  return {
    createSession: async (params: CreateSessionParams<T>): Promise<SessionData> => {
      await ensureInitialized();
      return await request({ transport, method: 'wallet_createSession', params });
    },
    getSession: async (): Promise<SessionData | undefined> => {
      await ensureInitialized();
      return await request({ transport, method: 'wallet_getSession' });
    },
    revokeSession: async (params?: RevokeSessionParams<T>) => {
      await ensureInitialized();
      initializationPromise = undefined;
      isInitialized = false;
      connectionPromise = undefined;
      await request({ transport, method: 'wallet_revokeSession', params });
      await transport.disconnect();
    },
    invokeMethod: async <S extends Scope<T>, M extends MethodName<T, S>>(
      params: InvokeMethodParams<T, S, M>,
    ): MethodReturn<T, S, M> => {
      await ensureInitialized();
      return await request({ transport, method: 'wallet_invokeMethod', params });
    },
    extendsRpcApi: <U extends RpcApi>(): MultichainApiClient<T & U> => {
      return getMultichainClient<T & U>({ transport });
    },
    onNotification: (callback: (data: unknown) => void) => {
      return transport.onNotification(callback);
    },
  };
}

async function request<T extends RpcApi, M extends MultichainApiMethod>({
  transport,
  method,
  params,
  timeout,
}: {
  transport: Transport;
  method: M;
  params?: MultichainApiParams<T, M>;
  timeout?: number;
}): Promise<MultichainApiReturn<T, M>> {
  const res = await transport.request<
    TransportRequest<M, MultichainApiParams<T, M>>,
    TransportResponse<MultichainApiReturn<T, M>>
  >(
    {
      method,
      params,
    },
    { timeout },
  );

  if (res?.error) {
    throw new MultichainApiError(res.error);
  }

  return res.result;
}
