import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import type { ConnectorRequest } from './connector-request.ts';

type EndReason = 'timeout' | 'callerClosed' | 'connectorClosed' | 'channelClosed';
type Options = {
  caller: EventEmitter;
  timeout: number;
  attachOnly?: true;
  gracefulClose?: true;
  attach(channel: WebSocket): void | (() => void);
  ended(reason: EndReason): void;
};
type Pending = { connector: WebSocket; attach(channel: WebSocket): void };

export function connectorStreams() {
  const waiting = new Map<string, Pending>();
  const openByConnector = new WeakMap<WebSocket, Set<() => void>>();

  function open(connector: WebSocket, request: ConnectorRequest, options: Options) {
    const ticket = randomUUID();
    const message = JSON.stringify({ ...request, ticket });
    const requests = openByConnector.get(connector) ?? new Set<() => void>();
    openByConnector.set(connector, requests);
    let channel: WebSocket | undefined;
    let detach: void | (() => void);
    const timer = setTimeout(() => end('timeout'), options.timeout);

    function callerClosed() {
      end('callerClosed');
    }
    function connectorClosed() {
      end('connectorClosed');
    }
    function channelClosed() {
      end('channelClosed');
    }
    function end(reason: EndReason) {
      if (close()) options.ended(reason);
    }
    function close() {
      if (!requests.delete(connectorClosed)) return false;
      if (!requests.size) openByConnector.delete(connector);
      clearTimeout(timer);
      waiting.delete(ticket);
      options.caller.off('close', callerClosed);
      detach?.();
      if (channel) {
        channel.off('close', channelClosed);
        if (options.gracefulClose) channel.close();
        else channel.terminate();
      }
      return true;
    }

    requests.add(connectorClosed);
    options.caller.once('close', callerClosed);
    waiting.set(ticket, {
      connector,
      attach(socket) {
        if (options.attachOnly) clearTimeout(timer);
        channel = socket;
        socket.once('close', channelClosed);
        detach = options.attach(socket);
      },
    });
    if (connector.readyState !== WebSocket.OPEN) queueMicrotask(connectorClosed);
    else
      connector.send(message, (error) => {
        if (error) connectorClosed();
      });
    return close;
  }

  return {
    open,
    attach(connector: WebSocket | undefined, ticket: string, channel: WebSocket) {
      const pending = waiting.get(ticket);
      if (!pending || pending.connector !== connector) return false;
      waiting.delete(ticket);
      pending.attach(channel);
      return true;
    },
    disconnect(connector: WebSocket) {
      for (const close of openByConnector.get(connector) ?? []) close();
    },
  };
}
