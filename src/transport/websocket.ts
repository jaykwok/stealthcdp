import WebSocket from 'ws';
import type { RawData } from 'ws';
import { DEFAULT_MAX_MESSAGE_BYTES, type Transport } from './transport.ts';
import { DisconnectedError, TimeoutError } from '../errors.ts';
import { asDisconnected } from '../protocol/errors.ts';
import {
  abortReason,
  CONNECT_TIMEOUT,
  positiveInt,
  timeoutValue,
  type WaitOptions,
} from '../utils.ts';
export class WebSocketTransport implements Transport {
  onmessage?: (message: string) => void;
  onclose?: (reason: Error) => void;
  private closed = false;
  private closing?: Promise<void>;
  private readonly socket: WebSocket;
  private readonly onMessage: (data: RawData, binary: boolean) => void;
  private readonly onClose: (code: number, reason: Buffer) => void;
  private readonly onError: (error: Error) => void;
  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.onMessage = (data: RawData, binary: boolean) => {
      if (this.closed) return;
      if (binary) {
        this.fail(new DisconnectedError('Expected a CDP text WebSocket message'));
        socket.terminate();
        return;
      }
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      this.onmessage?.(bytes.toString('utf8'));
    };
    this.onClose = (code, reason) => {
      this.detachListeners();
      this.fail(new DisconnectedError(`WebSocket closed (${code}): ${reason.toString()}`));
    };
    this.onError = (error) => {
      this.fail(asDisconnected(error, 'WebSocket transport error'));
      socket.terminate();
    };
    socket.on('message', this.onMessage);
    socket.on('close', this.onClose);
    socket.on('error', this.onError);
  }
  private detachListeners(): void {
    this.socket.off('message', this.onMessage);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
  }
  private fail(reason: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.(reason);
  }
  static async connect(
    url: string,
    options: WaitOptions & { maxMessageBytes?: number } = {},
  ): Promise<WebSocketTransport> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError('Expected a ws:// or wss:// browser endpoint');
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
      throw new TypeError('Expected a ws:// or wss:// browser endpoint');
    timeoutValue(options.timeout ?? CONNECT_TIMEOUT);
    const maxPayload = positiveInt(
      options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
      'maxMessageBytes',
    );
    if (options.signal?.aborted) throw abortReason(options.signal);
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload });
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.terminate();
        reject(error);
      };
      const abort = () => fail(abortReason(options.signal!));
      const timer = setTimeout(
        () => fail(new TimeoutError('WebSocket connection timed out')),
        options.timeout ?? CONNECT_TIMEOUT,
      );
      options.signal?.addEventListener('abort', abort, { once: true });
      const onError = (e: Error) =>
        fail(asDisconnected(e, 'Could not connect to browser WebSocket'));
      const onClose = () => fail(new DisconnectedError('Browser WebSocket closed before opening'));
      // Retain through aborted handshakes to consume late EventEmitter errors.
      socket.on('error', onError);
      socket.once('close', onClose);
      socket.once('open', () => {
        if (settled) {
          socket.terminate();
          return;
        }
        settled = true;
        cleanup();
        const transport = new WebSocketTransport(socket);
        socket.off('error', onError);
        socket.off('close', onClose);
        resolve(transport);
      });
    });
  }
  send(message: string): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new DisconnectedError('WebSocket is closed'));
    return new Promise((resolve, reject) =>
      this.socket.send(message, { binary: false, compress: false }, (error) =>
        error ? reject(asDisconnected(error, 'WebSocket send failed')) : resolve(),
      ),
    );
  }
  close(): Promise<void> {
    return (this.closing ??= new Promise((resolve) => {
      if (this.socket.readyState === WebSocket.CLOSED) {
        this.detachListeners();
        resolve();
        return;
      }
      const timer = setTimeout(() => this.socket.terminate(), 1000);
      this.socket.once('close', () => {
        clearTimeout(timer);
        this.detachListeners();
        resolve();
      });
      this.socket.close();
    }));
  }
}
