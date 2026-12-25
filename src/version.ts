import { readFileSync } from 'node:fs';

/** Package name and version, read once from package.json (works from src/ and dist/). */
export const PACKAGE = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { name: string; version: string };

/** Deliberately pinned MCP protocol versions (shared with CLI help without pulling in MCP SDK). */
export const MCP_PROTOCOL_VERSION = '2026-07-28';
export const MCP_COMPATIBLE_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
export const MCP_SUPPORTED_VERSIONS = [MCP_PROTOCOL_VERSION, ...MCP_COMPATIBLE_VERSIONS] as const;
