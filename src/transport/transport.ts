export const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

export interface Transport {
  onmessage?: (message: string) => void;
  onclose?: (reason: Error) => void;
  send(message: string): void | Promise<void>;
  close(): void | Promise<void>;
}
