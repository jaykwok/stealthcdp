// Transport-neutral operation result & annotation types shared across Runtime, Daemon RPC, and MCP.

export interface OpAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface OpResult {
  readonly isError: boolean;
  readonly data?: Record<string, unknown>;
  /** Distinct human-readable text override (e.g. rendered snapshot tree or Set-of-Marks legend). */
  readonly text?: string;
  /** Optional inline binary image payload (base64 + MIME type). */
  readonly image?: { readonly data: string; readonly mimeType: string };
}
