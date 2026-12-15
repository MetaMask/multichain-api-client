import { TransportError } from '../types/errors';
import type { TransportResponse } from '../types/transport';

export type PendingRequest = {
  resolve: (response: TransportResponse) => void;
  reject: (error: TransportError) => void;
};

// Requests have no timeout by default, so clearing the map alone leaves callers waiting forever.
export function rejectPendingRequests(requests: Map<number, PendingRequest>): void {
  for (const request of requests.values()) {
    request.reject(new TransportError('Transport disconnected'));
  }
  requests.clear();
}
