import { detectMetamaskExtensionId } from '../helpers/metamask';
import { getUniqueId, withTimeout } from '../helpers/utils';
import { TransportError, TransportTimeoutError } from '../types/errors';
import type { Transport, TransportResponse } from '../types/transport';
import { DEFAULT_REQUEST_TIMEOUT, DEFAULT_WARMUP_TIMEOUT, REQUEST_CAIP } from './constants';
import { type PendingRequest, rejectPendingRequests } from './pendingRequests';

/**
 * Creates a transport that communicates with the MetaMask extension via Chrome's externally_connectable API
 *
 * @param params - Configuration parameters for the transport
 * @param params.extensionId - Optional MetaMask extension ID. If not provided, it will be auto-detected.
 * @returns A Transport instance that communicates with the MetaMask extension
 *
 * @example
 * ```typescript
 * // Create transport with auto-detection of extension ID
 * const transport = getExternallyConnectableTransport();
 *
 * // Create transport with specific extension ID
 * const transport = getExternallyConnectableTransport({
 *   extensionId: '...'
 * });
 * ```
 */
export function getExternallyConnectableTransport(
  params: { extensionId?: string; defaultTimeout?: number; warmupTimeout?: number } = {},
): Transport {
  let { extensionId } = params;
  const { defaultTimeout = DEFAULT_REQUEST_TIMEOUT, warmupTimeout = DEFAULT_WARMUP_TIMEOUT } = params;
  let chromePort: chrome.runtime.Port | undefined;
  let connecting: { controller: AbortController; promise: Promise<void> } | undefined;
  let requestId = getUniqueId();
  const pendingRequests = new Map<number, PendingRequest>();

  /**
   * Storing notification callbacks.
   * If we detect a "notification" (a message without an id) coming from the extension or fallback, we'll call each callback in here.
   */
  const notificationCallbacks: Set<(data: unknown) => void> = new Set();

  /**
   * Handle messages from the extension
   * @param msg
   */
  function handleMessage(msg: { data: TransportResponse<unknown> }) {
    const { data } = msg;

    // Handle notifications (messages without id)
    if (data?.id === null || data?.id === undefined) {
      notifyCallbacks(data);
    } else {
      const request = pendingRequests.get(data.id);
      pendingRequests.delete(data.id);
      request?.resolve(data);
    }
  }

  /**
   * Fire our local notification callbacks
   */
  function notifyCallbacks(data: unknown) {
    for (const cb of notificationCallbacks) {
      try {
        cb(data);
      } catch (err) {
        console.log('[ChromeTransport] notifyCallbacks error:', err);
      }
    }
  }

  function removeAllNotificationListeners(): void {
    notificationCallbacks.clear();
  }

  function closePort(port: chrome.runtime.Port) {
    try {
      port.disconnect();
    } catch (err) {
      console.log('[ChromeTransport] disconnect error:', err);
    }
  }

  async function openPort(signal: AbortSignal) {
    try {
      if (!extensionId) {
        const detectedId = await detectMetamaskExtensionId(signal);
        signal.throwIfAborted();
        extensionId = detectedId;
      }

      const pendingPort = chrome.runtime.connect(extensionId);

      let isActive = true;
      pendingPort.onDisconnect.addListener(() => {
        isActive = false;
        if (chromePort === pendingPort) {
          chromePort = undefined;
          rejectPendingRequests(pendingRequests);
        }
      });

      // Give Chrome a tick to report an unavailable extension.
      await new Promise<void>((resolve) => {
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        const timer = setTimeout(finish, 10);
        signal.addEventListener('abort', finish);
      });
      if (signal.aborted && isActive) {
        closePort(pendingPort);
      }
      signal.throwIfAborted();
      if (!isActive) {
        throw new Error(`No extension found with id: ${extensionId}`);
      }

      // Listen to messages from the extension
      pendingPort.onMessage.addListener((message) => {
        if (chromePort === pendingPort) {
          handleMessage(message);
        }
      });

      // Assign the port at the end to avoid race conditions
      chromePort = pendingPort;
    } catch (err) {
      throw new TransportError('Failed to connect to MetaMask', err);
    }
  }

  return {
    warmupTimeout,
    connect: async () => {
      if (chromePort) {
        return;
      }
      // A second port would leave requests on the first one without a listener.
      if (!connecting) {
        const controller = new AbortController();
        const promise = openPort(controller.signal).finally(() => {
          // A retry can start before the cancelled connection settles.
          if (connecting?.controller === controller) {
            connecting = undefined;
          }
        });
        connecting = { controller, promise };
      }
      return connecting.promise;
    },
    disconnect: async () => {
      if (!connecting && !chromePort) {
        return;
      }
      connecting?.controller.abort();
      connecting = undefined;
      const port = chromePort;
      chromePort = undefined;
      removeAllNotificationListeners();
      rejectPendingRequests(pendingRequests);
      if (port) {
        closePort(port);
      }
    },
    isConnected: () => chromePort !== undefined,
    request: async <ParamsType extends Object, ReturnType extends TransportResponse>(
      params: ParamsType,
      options: { timeout?: number } = {},
    ): Promise<ReturnType> => {
      const { timeout = defaultTimeout } = options;
      const currentChromePort = chromePort;
      if (!currentChromePort) {
        throw new TransportError('Chrome port not connected');
      }
      const id = requestId++;
      const requestPayload = {
        id,
        jsonrpc: '2.0',
        ...params,
      };

      try {
        return await withTimeout(
          new Promise<ReturnType>((resolve, reject) => {
            pendingRequests.set(id, { resolve: (value) => resolve(value as ReturnType), reject });
            currentChromePort.postMessage({ type: REQUEST_CAIP, data: requestPayload });
          }),
          timeout,
          () => new TransportTimeoutError(),
        );
      } catch (err) {
        // Ensure we cleanup pendingRequests on timeout (or any error before resolution) to avoid memory leaks
        if (pendingRequests.has(id)) {
          pendingRequests.delete(id);
        }
        throw err;
      }
    },
    onNotification: (callback: (data: unknown) => void) => {
      notificationCallbacks.add(callback);
      return () => {
        notificationCallbacks.delete(callback);
      };
    },
  };
}
