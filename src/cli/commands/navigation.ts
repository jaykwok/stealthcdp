import { waitUntilSchema } from '../../mcp/ops/index.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import { applyNavExpectFlags, NAV_WAIT_HELP_OPTIONS, NAV_WAIT_VALUE } from '../flags/condition.ts';
import { POST_SNAP_VALUE, takePostSnapshotFlags } from '../flags/snapshot.ts';
import { pickFlags, takeBoolFlag, takeStringFlag } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

const WAIT_UNTIL_CHOICES = waitUntilSchema.unwrap().options.join('|');
const NAV_BOOL = [...CONN_BOOL] as const;
const OPEN_VALUE = [
  ...CONN_VALUE,
  '--timeout',
  '--wait-until',
  '--expect',
  '--tag',
  '--expected-previous-tab-id',
  '--expected-session-id',
  '--ephemeral',
  '--clone-session-storage-from-tab-id',
  ...NAV_WAIT_VALUE,
  ...POST_SNAP_VALUE,
] as const;
const NAV_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  '--wait-until',
  '--expect',
  ...NAV_WAIT_VALUE,
  ...POST_SNAP_VALUE,
] as const;

function applyNavTopFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
  cmd: string,
): void {
  const waitUntil = takeStringFlag(flags, '--wait-until');
  if (waitUntil !== undefined) toolArgs.waitUntil = waitUntil;
  applyNavExpectFlags(flags, toolArgs, cmd);
  const snapshot = takePostSnapshotFlags(flags);
  if (snapshot !== undefined) toolArgs.snapshot = snapshot;
}

export const NAVIGATION_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'open',
      group: 'navigation',
      summary: 'Open a tab (lazily starts local daemon and launches Chrome if needed)',
      usage:
        'stealthcdp open [url] [--background] [--tag <t> [--unique-tag [--expected-previous-tab-id <id>] [--expected-session-id <sid>]]] [--protected] [--ephemeral connection] [--clone-session-storage-from-tab-id <tabId>] [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snapshot <true|false|json>]',
      options: [
        '--background                open tab without stealing focus',
        '--tag <tag>                 attach a session-scoped tag to the new tab',
        '--unique-tag                enforce unique tag (rejects conflicts unless --expected-previous-tab-id matches sole unprotected holder)',
        '--expected-previous-tab-id <id>  expected previous tabId holding --tag when migrating (requires --unique-tag)',
        '--expected-session-id <id>  require matching browser sessionId for unique tag migration (requires --unique-tag)',
        '--protected                 protect tab from closing unless --force is passed',
        '--ephemeral <connection>    auto-close tab when a persistent connection closes',
        '--clone-session-storage-from-tab-id <tabId>  seed new tab sessionStorage in memory from an explicit same-origin live tab',
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snapshot <true|false|json>  attach post-navigation snapshot',
      ],
      examples: [
        ['open', 'https://example.test', '--wait-until', 'domcontentloaded'],
        ['open', 'https://example.test', '--background', '--tag', 'batch1', '--snapshot', 'true'],
      ],
      boolFlags: [...NAV_BOOL, '--background', '--protected', '--unique-tag'],
      valueFlags: [...OPEN_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp open [url] [--background] [--tag <t>] [--protected]');
      const toolArgs: Record<string, unknown> = { action: 'open' };
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      if (ctx.positionals[0]) toolArgs.url = ctx.positionals[0];
      const background = takeBoolFlag(ctx.flags, '--background');
      if (background !== undefined) toolArgs.background = background;
      const protectedVal = takeBoolFlag(ctx.flags, '--protected');
      if (protectedVal !== undefined) toolArgs.protected = protectedVal;
      const tag = takeStringFlag(ctx.flags, '--tag');
      if (tag !== undefined) toolArgs.tag = tag;
      const uniqueTag = takeBoolFlag(ctx.flags, '--unique-tag');
      if (uniqueTag !== undefined) toolArgs.uniqueTag = uniqueTag;
      const expectedPreviousTabId = takeStringFlag(ctx.flags, '--expected-previous-tab-id');
      if (expectedPreviousTabId !== undefined) {
        toolArgs.expectedPreviousTabId = expectedPreviousTabId;
      }
      const expectedSessionId = takeStringFlag(ctx.flags, '--expected-session-id');
      if (expectedSessionId !== undefined) toolArgs.expectedSessionId = expectedSessionId;
      const cloneFrom = takeStringFlag(ctx.flags, '--clone-session-storage-from-tab-id');
      if (cloneFrom !== undefined) toolArgs.cloneSessionStorageFromTabId = cloneFrom;
      const ephemeral = takeStringFlag(ctx.flags, '--ephemeral');
      if (ephemeral !== undefined) {
        if (ephemeral !== 'connection') {
          throw new TypeError(`Invalid --ephemeral value: ${ephemeral} (expected "connection")`);
        }
        toolArgs.ephemeral = ephemeral;
      }
      if (toolArgs.uniqueTag === true && tag === undefined) {
        throw new TypeError('Option --unique-tag requires --tag <tag> in stealthcdp open');
      }
      if (
        (expectedPreviousTabId !== undefined || expectedSessionId !== undefined) &&
        toolArgs.uniqueTag !== true
      ) {
        throw new TypeError(
          'Options --expected-previous-tab-id and --expected-session-id require --unique-tag in stealthcdp open',
        );
      }
      if (expectedPreviousTabId === 'active') {
        throw new TypeError(
          'Option --expected-previous-tab-id requires an explicit tabId such as "t1", not "active"',
        );
      }
      if (cloneFrom !== undefined) {
        if (!cloneFrom.trim() || cloneFrom === 'active') {
          throw new TypeError(
            'Option --clone-session-storage-from-tab-id requires an explicit tabId such as "t1", not "active"',
          );
        }
        if (!ctx.positionals[0] || ctx.positionals[0] === 'about:blank') {
          throw new TypeError(
            'Option --clone-session-storage-from-tab-id requires an explicit same-origin HTTP(S) URL in stealthcdp open',
          );
        }
      }
      applyNavTopFlags(ctx.flags, toolArgs, 'open');
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'open' };
    },
  },
  {
    spec: {
      name: 'goto',
      group: 'navigation',
      summary: 'Navigate active or --tab-id <t1> tab to a URL',
      usage:
        'stealthcdp goto <url> [--reload-if-same-document] [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snapshot <true|false|json>]',
      options: [
        '--reload-if-same-document   force full reload if already on same document/hash',
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snapshot <true|false|json>  attach post-navigation snapshot',
      ],
      examples: [
        [
          'goto',
          'https://example.test',
          '--wait-until',
          'domcontentloaded',
          '--wait-css',
          '#ready',
        ],
        [
          'goto',
          'https://example.test/#v2',
          '--reload-if-same-document',
          '--snapshot',
          '{"mode":"diff"}',
        ],
      ],
      boolFlags: [...NAV_BOOL, '--reload-if-same-document'],
      valueFlags: [...NAV_VALUE],
    },
    build(ctx) {
      if (!ctx.positionals[0] || ctx.positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp goto <url>');
      }
      const toolArgs: Record<string, unknown> = {
        action: 'goto',
        url: ctx.positionals[0],
      };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      const reloadIfSameDocument = takeBoolFlag(ctx.flags, '--reload-if-same-document');
      if (reloadIfSameDocument !== undefined) toolArgs.reloadIfSameDocument = reloadIfSameDocument;
      applyNavTopFlags(ctx.flags, toolArgs, 'goto');
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'goto' };
    },
  },
  {
    spec: {
      name: 'back',
      group: 'navigation',
      summary: 'Navigate back in session history',
      usage:
        'stealthcdp back [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snapshot <true|false|json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snapshot <true|false|json>  attach post-navigation snapshot',
      ],
      examples: [['back', '--snapshot', '{"mode":"diff"}']],
      boolFlags: [...NAV_BOOL],
      valueFlags: [...NAV_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(0, 'stealthcdp back');
      const toolArgs: Record<string, unknown> = { action: 'back' };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      applyNavTopFlags(ctx.flags, toolArgs, 'back');
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'back' };
    },
  },
  {
    spec: {
      name: 'forward',
      group: 'navigation',
      summary: 'Navigate forward in session history',
      usage:
        'stealthcdp forward [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snapshot <true|false|json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snapshot <true|false|json>  attach post-navigation snapshot',
      ],
      examples: [['forward', '--snapshot', '{"mode":"diff"}']],
      boolFlags: [...NAV_BOOL],
      valueFlags: [...NAV_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(0, 'stealthcdp forward');
      const toolArgs: Record<string, unknown> = { action: 'forward' };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      applyNavTopFlags(ctx.flags, toolArgs, 'forward');
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'forward' };
    },
  },
  {
    spec: {
      name: 'reload',
      group: 'navigation',
      summary: 'Reload the active or --tab-id <t1> tab',
      usage:
        'stealthcdp reload [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snapshot <true|false|json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snapshot <true|false|json>  attach post-navigation snapshot',
      ],
      examples: [['reload', '--wait-until', 'load']],
      boolFlags: [...NAV_BOOL],
      valueFlags: [...NAV_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(0, 'stealthcdp reload');
      const toolArgs: Record<string, unknown> = { action: 'reload' };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      applyNavTopFlags(ctx.flags, toolArgs, 'reload');
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'reload' };
    },
  },
  {
    spec: {
      name: 'tabs',
      group: 'navigation',
      summary:
        'List open tabs (sessionId, tag, protected, owned), frames, dialogs, and status without launching Chrome',
      usage: 'stealthcdp tabs [--filter <pat>] [--tag <pat>] [--only-owned] [--verbose]',
      options: [
        '--filter <pat>              substring or * glob matching tab URL or title',
        '--tag <pat>                 substring or * glob matching session tab tag',
        '--only-owned                include only tabs opened by this session (excludes external tabs)',
        '--verbose                   include inputPolicy, lastInput, and readyState',
      ],
      examples: [
        ['tabs'],
        ['tabs', '--filter', '*example*', '--only-owned', '--verbose', '--json'],
      ],
      boolFlags: [...CONN_BOOL, '--only-owned', '--verbose'],
      valueFlags: [...CONN_VALUE, '--filter', '--tag'],
    },
    build(ctx) {
      ctx.assertMaxPositionals(
        0,
        'stealthcdp tabs [--filter <pat>] [--tag <pat>] [--only-owned] [--verbose]',
      );
      const toolArgs: Record<string, unknown> = {};
      pickFlags(ctx.flags, toolArgs, {
        '--filter': 'filter',
        '--tag': 'tag',
        '--only-owned': ['onlyOwned', 'bool'],
        '--verbose': ['verbose', 'bool'],
      });
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_tabs', toolArgs, sourceCommand: 'tabs' };
    },
  },
  {
    spec: {
      name: 'tab-meta',
      group: 'navigation',
      summary: 'Update session-scoped tag or close protection on an existing tab',
      usage:
        'stealthcdp tab-meta <tabId> [--tag <tag> [--unique-tag [--expected-previous-tab-id <id>] [--expected-session-id <sid>]]|--clear-tag] [--protected|--no-protected]',
      options: [
        '--tag <tag>                 set session-scoped tag on the tab',
        '--unique-tag                enforce unique tag (rejects conflicts unless --expected-previous-tab-id matches sole unprotected holder)',
        '--expected-previous-tab-id <id>  expected previous tabId holding --tag when migrating (requires --unique-tag)',
        '--expected-session-id <id>  require matching browser sessionId for unique tag migration (requires --unique-tag)',
        '--clear-tag                 remove any session tag from the tab',
        '--protected | --no-protected  enable or disable close protection (requires --force to close)',
      ],
      examples: [
        ['tab-meta', 't1', '--tag', 'home', '--protected'],
        ['tab-meta', 't2', '--tag', 'report', '--unique-tag', '--expected-previous-tab-id', 't1'],
        ['tab-meta', 't1', '--no-protected', '--clear-tag'],
      ],
      boolFlags: [...CONN_BOOL, '--protected', '--clear-tag', '--unique-tag'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        '--tag',
        '--expected-previous-tab-id',
        '--expected-session-id',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(
        1,
        'stealthcdp tab-meta <tabId> [--tag <tag> [--unique-tag ...]|--clear-tag] [--protected|--no-protected]',
      );
      if (ctx.positionals[0] && ctx.tabId !== undefined) {
        throw new TypeError(
          'Pass either a positional tabId or --tab-id <id> in tab-meta, not both',
        );
      }
      const targetTab = ctx.positionals[0] ?? ctx.tabId;
      if (!targetTab) {
        throw new TypeError(
          'Usage: stealthcdp tab-meta <tabId> [--tag <tag>|--clear-tag] [--protected|--no-protected]',
        );
      }
      if (targetTab === 'active') {
        throw new TypeError(
          'stealthcdp tab-meta requires an explicit tabId such as "t1", not "active"',
        );
      }
      const tag = takeStringFlag(ctx.flags, '--tag');
      const clearTag = takeBoolFlag(ctx.flags, '--clear-tag');
      const uniqueTag = takeBoolFlag(ctx.flags, '--unique-tag');
      const expectedPreviousTabId = takeStringFlag(ctx.flags, '--expected-previous-tab-id');
      const expectedSessionId = takeStringFlag(ctx.flags, '--expected-session-id');
      if (tag !== undefined && clearTag !== undefined) {
        throw new TypeError('Specify either --tag or --clear-tag in stealthcdp tab-meta, not both');
      }
      if (uniqueTag === true && tag === undefined) {
        throw new TypeError('Option --unique-tag requires --tag <tag> in stealthcdp tab-meta');
      }
      if (
        (expectedPreviousTabId !== undefined || expectedSessionId !== undefined) &&
        uniqueTag !== true
      ) {
        throw new TypeError(
          'Options --expected-previous-tab-id and --expected-session-id require --unique-tag in stealthcdp tab-meta',
        );
      }
      if (expectedPreviousTabId === 'active') {
        throw new TypeError(
          'Option --expected-previous-tab-id requires an explicit tabId such as "t1", not "active"',
        );
      }
      const protectedVal = takeBoolFlag(ctx.flags, '--protected');
      ctx.assertNoRemainingFlags('tab-meta');
      if (tag === undefined && clearTag !== true && protectedVal === undefined) {
        throw new TypeError(
          'stealthcdp tab-meta requires at least one of --tag, --clear-tag, --protected, or --no-protected',
        );
      }
      const toolArgs: Record<string, unknown> = {
        action: 'tab_meta',
        tabId: targetTab,
      };
      if (tag !== undefined) toolArgs.tag = tag;
      else if (clearTag === true) toolArgs.tag = null;
      if (uniqueTag !== undefined) toolArgs.uniqueTag = uniqueTag;
      if (expectedPreviousTabId !== undefined) {
        toolArgs.expectedPreviousTabId = expectedPreviousTabId;
      }
      if (expectedSessionId !== undefined) toolArgs.expectedSessionId = expectedSessionId;
      if (protectedVal !== undefined) toolArgs.protected = protectedVal;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      return { kind: 'tool', toolName: 'browser_navigate', toolArgs, sourceCommand: 'tab-meta' };
    },
  },
  {
    spec: {
      name: 'close',
      group: 'navigation',
      summary:
        'Close a specific tab (explicit tabId), session-owned tabs with exact --tag, or the whole browser',
      usage:
        'stealthcdp close <tabId> [--expected-tag <t>] [--expected-session-id <sid>] [--only-owned] [--force] | --tab-id <tabId> [...] | --tag <tag> [--force] | browser',
      options: [
        '--tag <tag>                 close session-owned tabs with exact matching tag (skips external and protected tabs unless --force)',
        '--expected-tag <tag>        require target tab to currently hold this exact tag (single-tab close)',
        '--expected-session-id <id>  require current browser sessionId to match (single-tab close)',
        '--only-owned                refuse to close external tabs not opened by this session (single-tab close)',
        '--force                     force closing protected tab(s) (does not widen tag or ownership matching)',
      ],
      examples: [
        ['close', 't1'],
        ['close', 't1', '--expected-tag', 'batch1', '--only-owned'],
        ['close', 'browser'],
      ],
      boolFlags: [...CONN_BOOL, '--only-owned', '--force'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        '--tag',
        '--expected-tag',
        '--expected-session-id',
      ],
    },
    build(ctx) {
      const force = takeBoolFlag(ctx.flags, '--force');
      const onlyOwned = takeBoolFlag(ctx.flags, '--only-owned');
      const closeTag = takeStringFlag(ctx.flags, '--tag');
      const expectedTag = takeStringFlag(ctx.flags, '--expected-tag');
      const expectedSessionId = takeStringFlag(ctx.flags, '--expected-session-id');
      ctx.assertNoRemainingFlags('close');
      if (ctx.positionals.length > 1) {
        throw new TypeError(
          'Usage: stealthcdp close <tabId> | --tab-id <tabId> | --tag <tag> | browser',
        );
      }
      if (closeTag !== undefined) {
        const normalizedTag = closeTag.trim();
        if (!normalizedTag) {
          throw new TypeError('Option --tag requires a non-empty tag in stealthcdp close');
        }
        // eslint-disable-next-line no-control-regex -- match server tabTagSchema control-char guard
        if (normalizedTag.length > 100 || /[\x00-\x1f\x7f]/.test(normalizedTag)) {
          throw new TypeError(
            'Option --tag must be 1–100 characters without control characters in stealthcdp close',
          );
        }
        if (
          ctx.positionals.length > 0 ||
          ctx.tabId !== undefined ||
          expectedTag !== undefined ||
          expectedSessionId !== undefined ||
          onlyOwned !== undefined
        ) {
          throw new TypeError(
            'Cannot combine --tag with a tabId, --tab-id, browser, --expected-tag, --expected-session-id, or --only-owned in close',
          );
        }
        return {
          kind: 'close_by_tag',
          tag: normalizedTag,
          force: force === true,
          ...(ctx.timeout !== undefined ? { timeout: ctx.timeout } : {}),
        };
      }
      if (ctx.positionals[0] === 'browser') {
        if (
          ctx.tabId !== undefined ||
          force !== undefined ||
          expectedTag !== undefined ||
          expectedSessionId !== undefined ||
          onlyOwned !== undefined
        ) {
          throw new TypeError(
            'Cannot combine --tab-id, --force, --expected-tag, --expected-session-id, or --only-owned with browser in close',
          );
        }
        const toolArgs: Record<string, unknown> = { command: { action: 'close_browser' } };
        if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
        return { kind: 'tool', toolName: 'browser_admin', toolArgs, sourceCommand: 'close' };
      }
      if (ctx.positionals[0] || ctx.tabId !== undefined) {
        if (ctx.positionals[0] && ctx.tabId !== undefined) {
          throw new TypeError('Pass either a positional tabId or --tab-id <id>, not both');
        }
        const targetTab = ctx.positionals[0] ?? ctx.tabId!;
        if (targetTab === 'active') {
          throw new TypeError(
            'stealthcdp close requires an explicit tabId such as "t1", not "active"',
          );
        }
        const toolArgs: Record<string, unknown> = { tabId: targetTab };
        if (force !== undefined) toolArgs.force = force;
        if (expectedTag !== undefined) toolArgs.expectedTag = expectedTag;
        if (expectedSessionId !== undefined) toolArgs.expectedSessionId = expectedSessionId;
        if (onlyOwned !== undefined) toolArgs.onlyOwned = onlyOwned;
        if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
        return { kind: 'tool', toolName: 'browser_close_tab', toolArgs, sourceCommand: 'close' };
      }
      throw new TypeError(
        'Usage: stealthcdp close <tabId> | --tab-id <tabId> | --tag <tag> | browser',
      );
    },
  },
];
