import { waitUntilSchema } from '../../mcp/ops/index.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import { applyNavExpectFlags, NAV_WAIT_HELP_OPTIONS, NAV_WAIT_VALUE } from '../flags/condition.ts';
import { POST_SNAP_BOOL, POST_SNAP_VALUE, takePostSnapshotFlags } from '../flags/snapshot.ts';
import { pickFlags, takeBoolFlag, takeStringFlag, takeTriStateBool } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

const WAIT_UNTIL_CHOICES = waitUntilSchema.unwrap().options.join('|');
const NAV_BOOL = [...CONN_BOOL, ...POST_SNAP_BOOL] as const;
const OPEN_VALUE = [
  ...CONN_VALUE,
  '--timeout',
  '--wait-until',
  '--expect',
  '--tag',
  '--expected-previous-tab',
  '--expected-session-id',
  '--ephemeral',
  '--clone-session-storage-from',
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
        'stealthcdp open [url] [--background] [--tag <t> [--unique [--expected-previous-tab <id>] [--expected-session-id <sid>]]] [--protect] [--ephemeral connection] [--clone-session-storage-from <tabId>] [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--background                open tab without stealing focus',
        '--tag <tag>                 attach a session-scoped tag to the new tab',
        '--unique                    enforce unique tag (rejects conflicts unless --expected-previous-tab matches sole unprotected holder)',
        '--expected-previous-tab <id>  expected previous tabId holding --tag when migrating (requires --unique)',
        '--expected-session-id <id>  require matching browser sessionId for unique tag migration (requires --unique)',
        '--protect                   protect tab from closing unless --force is passed',
        '--ephemeral <connection>    auto-close tab when a persistent connection closes',
        '--clone-session-storage-from <tabId>  seed new tab sessionStorage in memory from an explicit same-origin live tab',
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
      ],
      examples: [
        ['open', 'https://example.test', '--wait-until', 'domcontentloaded'],
        ['open', 'https://example.test', '--background', '--tag', 'batch1', '--snap'],
      ],
      boolFlags: [...NAV_BOOL, '--background', '--protect', '--unique'],
      valueFlags: [...OPEN_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp open [url] [--background] [--tag <t>] [--protect]');
      const toolArgs: Record<string, unknown> = { action: 'open' };
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      if (ctx.positionals[0]) toolArgs.url = ctx.positionals[0];
      if (takeBoolFlag(ctx.flags, '--background')) toolArgs.background = true;
      if (takeBoolFlag(ctx.flags, '--protect')) toolArgs.protected = true;
      const tag = takeStringFlag(ctx.flags, '--tag');
      if (tag !== undefined) toolArgs.tag = tag;
      if (takeBoolFlag(ctx.flags, '--unique')) toolArgs.uniqueTag = true;
      const expectedPreviousTabId = takeStringFlag(ctx.flags, '--expected-previous-tab');
      if (expectedPreviousTabId !== undefined) {
        toolArgs.expectedPreviousTabId = expectedPreviousTabId;
      }
      const expectedSessionId = takeStringFlag(ctx.flags, '--expected-session-id');
      if (expectedSessionId !== undefined) toolArgs.expectedSessionId = expectedSessionId;
      const cloneFrom = takeStringFlag(ctx.flags, '--clone-session-storage-from');
      if (cloneFrom !== undefined) toolArgs.cloneSessionStorageFromTabId = cloneFrom;
      const ephemeral = takeStringFlag(ctx.flags, '--ephemeral');
      if (ephemeral !== undefined) {
        if (ephemeral !== 'connection') {
          throw new TypeError(`Invalid --ephemeral value: ${ephemeral} (expected "connection")`);
        }
        toolArgs.ephemeral = ephemeral;
      }
      if (toolArgs.uniqueTag === true && tag === undefined) {
        throw new TypeError('Option --unique requires --tag <tag> in stealthcdp open');
      }
      if (
        (expectedPreviousTabId !== undefined || expectedSessionId !== undefined) &&
        toolArgs.uniqueTag !== true
      ) {
        throw new TypeError(
          'Options --expected-previous-tab and --expected-session-id require --unique in stealthcdp open',
        );
      }
      if (expectedPreviousTabId === 'active') {
        throw new TypeError(
          'Option --expected-previous-tab requires an explicit tabId such as "t1", not "active"',
        );
      }
      if (cloneFrom !== undefined) {
        if (!cloneFrom.trim() || cloneFrom === 'active') {
          throw new TypeError(
            'Option --clone-session-storage-from requires an explicit tabId such as "t1", not "active"',
          );
        }
        if (!ctx.positionals[0] || ctx.positionals[0] === 'about:blank') {
          throw new TypeError(
            'Option --clone-session-storage-from requires an explicit same-origin HTTP(S) URL in stealthcdp open',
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
      summary: 'Navigate active or --tab <t1> tab to a URL',
      usage:
        'stealthcdp goto <url> [--reload] [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--reload                    force full reload if already on same document/hash',
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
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
        ['goto', 'https://example.test/#v2', '--reload', '--diff'],
      ],
      boolFlags: [...NAV_BOOL, '--reload'],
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
      if (takeBoolFlag(ctx.flags, '--reload')) toolArgs.reloadIfSameDocument = true;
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
        'stealthcdp back [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
      ],
      examples: [['back', '--diff']],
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
        'stealthcdp forward [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
      ],
      examples: [['forward', '--diff']],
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
      summary: 'Reload the active or --tab <t1> tab',
      usage:
        'stealthcdp reload [--wait-until <s>] [--wait-text <t>|--wait-css <sel>|--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
        ...NAV_WAIT_HELP_OPTIONS,
        '--expect <json>             verify destination condition after navigation',
        '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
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
      });
      if (takeBoolFlag(ctx.flags, '--verbose')) toolArgs.verbose = true;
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
        'stealthcdp tab-meta <tabId> [--tag <tag> [--unique [--expected-previous-tab <id>] [--expected-session-id <sid>]]|--clear-tag] [--protect|--unprotect]',
      options: [
        '--tag <tag>                 set session-scoped tag on the tab',
        '--unique                    enforce unique tag (rejects conflicts unless --expected-previous-tab matches sole unprotected holder)',
        '--expected-previous-tab <id>  expected previous tabId holding --tag when migrating (requires --unique)',
        '--expected-session-id <id>  require matching browser sessionId for unique tag migration (requires --unique)',
        '--clear-tag                 remove any session tag from the tab',
        '--protect | --unprotect     enable or disable close protection (requires --force to close)',
      ],
      examples: [
        ['tab-meta', 't1', '--tag', 'home', '--protect'],
        ['tab-meta', 't2', '--tag', 'report', '--unique', '--expected-previous-tab', 't1'],
        ['tab-meta', 't1', '--unprotect', '--clear-tag'],
      ],
      boolFlags: [...CONN_BOOL, '--protect', '--unprotect', '--clear-tag', '--unique'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        '--tag',
        '--expected-previous-tab',
        '--expected-session-id',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(
        1,
        'stealthcdp tab-meta <tabId> [--tag <tag> [--unique ...]|--clear-tag] [--protect|--unprotect]',
      );
      if (ctx.positionals[0] && ctx.tabId !== undefined) {
        throw new TypeError('Pass either a positional tabId or --tab <id> in tab-meta, not both');
      }
      const targetTab = ctx.positionals[0] ?? ctx.tabId;
      if (!targetTab) {
        throw new TypeError(
          'Usage: stealthcdp tab-meta <tabId> [--tag <tag>|--clear-tag] [--protect|--unprotect]',
        );
      }
      if (targetTab === 'active') {
        throw new TypeError(
          'stealthcdp tab-meta requires an explicit tabId such as "t1", not "active"',
        );
      }
      const tag = takeStringFlag(ctx.flags, '--tag');
      const clearTag = takeBoolFlag(ctx.flags, '--clear-tag');
      const uniqueTag = takeBoolFlag(ctx.flags, '--unique');
      const expectedPreviousTabId = takeStringFlag(ctx.flags, '--expected-previous-tab');
      const expectedSessionId = takeStringFlag(ctx.flags, '--expected-session-id');
      if (tag !== undefined && clearTag !== undefined) {
        throw new TypeError('Specify either --tag or --clear-tag in stealthcdp tab-meta, not both');
      }
      if (uniqueTag === true && tag === undefined) {
        throw new TypeError('Option --unique requires --tag <tag> in stealthcdp tab-meta');
      }
      if (
        (expectedPreviousTabId !== undefined || expectedSessionId !== undefined) &&
        uniqueTag !== true
      ) {
        throw new TypeError(
          'Options --expected-previous-tab and --expected-session-id require --unique in stealthcdp tab-meta',
        );
      }
      if (expectedPreviousTabId === 'active') {
        throw new TypeError(
          'Option --expected-previous-tab requires an explicit tabId such as "t1", not "active"',
        );
      }
      const protectedVal = takeTriStateBool(ctx.flags, '--protect', '--unprotect');
      ctx.assertNoRemainingFlags('tab-meta');
      if (tag === undefined && clearTag !== true && protectedVal === undefined) {
        throw new TypeError(
          'stealthcdp tab-meta requires at least one of --tag, --clear-tag, --protect, or --unprotect',
        );
      }
      const toolArgs: Record<string, unknown> = {
        action: 'tab_meta',
        tabId: targetTab,
      };
      if (tag !== undefined) toolArgs.tag = tag;
      else if (clearTag === true) toolArgs.tag = null;
      if (uniqueTag === true) toolArgs.uniqueTag = true;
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
        'stealthcdp close <tabId> [--force] | --tab <tabId> [--force] | --tag <tag> [--force] | browser | --all',
      options: [
        '--tag <tag>                 close session-owned tabs with exact matching tag (skips external and protected tabs unless --force)',
        '--force                     force closing protected tab(s) (does not widen tag or ownership matching)',
        '--all                       close the entire browser (requires admin extension)',
      ],
      examples: [
        ['close', 't1'],
        ['close', 'browser'],
      ],
      boolFlags: [...CONN_BOOL, '--all', '--force'],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, '--tag'],
    },
    build(ctx) {
      const closeAll = takeBoolFlag(ctx.flags, '--all') === true;
      const force = takeBoolFlag(ctx.flags, '--force') === true;
      const closeTag = takeStringFlag(ctx.flags, '--tag');
      ctx.assertNoRemainingFlags('close');
      if (ctx.positionals.length > 1) {
        throw new TypeError(
          'Usage: stealthcdp close <tabId> | --tab <tabId> | --tag <tag> | browser | --all',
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
        if (closeAll || ctx.positionals.length > 0 || ctx.tabId !== undefined) {
          throw new TypeError(
            'Cannot combine --tag with a tabId, --tab, browser, or --all in close',
          );
        }
        return {
          kind: 'close_by_tag',
          tag: normalizedTag,
          force,
          ...(ctx.timeout !== undefined ? { timeout: ctx.timeout } : {}),
        };
      }
      if (closeAll) {
        if (ctx.positionals.length > 0 || ctx.tabId !== undefined || force) {
          throw new TypeError(
            'Cannot combine --all with a tabId, --force, or browser target in close',
          );
        }
        const toolArgs: Record<string, unknown> = { command: { action: 'close_browser' } };
        if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
        return { kind: 'tool', toolName: 'browser_admin', toolArgs, sourceCommand: 'close' };
      }
      if (ctx.positionals[0] === 'browser') {
        if (ctx.tabId !== undefined || force) {
          throw new TypeError('Cannot combine --tab or --force with browser in close');
        }
        const toolArgs: Record<string, unknown> = { command: { action: 'close_browser' } };
        if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
        return { kind: 'tool', toolName: 'browser_admin', toolArgs, sourceCommand: 'close' };
      }
      if (ctx.positionals[0] || ctx.tabId !== undefined) {
        if (ctx.positionals[0] && ctx.tabId !== undefined) {
          throw new TypeError('Pass either a positional tabId or --tab <id>, not both');
        }
        const targetTab = ctx.positionals[0] ?? ctx.tabId!;
        if (targetTab === 'active') {
          throw new TypeError(
            'stealthcdp close requires an explicit tabId such as "t1", not "active"',
          );
        }
        const toolArgs: Record<string, unknown> = { tabId: targetTab };
        if (force) toolArgs.force = true;
        if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
        return { kind: 'tool', toolName: 'browser_close_tab', toolArgs, sourceCommand: 'close' };
      }
      throw new TypeError(
        'Usage: stealthcdp close <tabId> | --tab <tabId> | --tag <tag> | browser | --all',
      );
    },
  },
];
