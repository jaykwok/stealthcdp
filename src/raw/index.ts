export { Connection, Session, TargetSession } from '../protocol/connection.ts';
export { SessionEndedError, type EndReason, type SessionEndReason } from '../errors.ts';
export type {
  Command,
  Event,
  Params,
  Result,
  EventParams,
  CdpEvent,
  ConnectionOptions,
  DrainOptions,
  TraceEntry,
  ConnectionObserver,
  ResponseObservation,
} from '../protocol/connection.ts';
export {
  READ_ONLY_BLOCKED_COMMANDS,
  createCommandGuard,
  composeBeforeSend,
} from '../protocol/guard.ts';
export type { CommandGuardOptions } from '../protocol/guard.ts';
export type { Transport } from '../transport/transport.ts';
export { WebSocketTransport } from '../transport/websocket.ts';
export { PipeTransport, PipeDecoder } from '../transport/pipe.ts';
export { InputScope, createInputScope } from '../input/scope.ts';
export type { InputScopeOptions, InputScopeRunOptions, ScopedInput } from '../input/scope.ts';
export { Composition } from '../input/composition.ts';
export type { CompositionSelection, CompositionOptions } from '../input/composition.ts';
export {
  Mouse,
  Keyboard,
  keyDefinition,
  characterKey,
  requiresShift,
  parseChord,
} from '../input/input.ts';
export type {
  ComposeOptions,
  KeyDefinition,
  CharacterKey,
  KeyboardSegmentContext,
  KeyboardTypeOptions,
  MouseWheelNotchContext,
  MouseWheelOptions,
} from '../input/input.ts';
export { InputActionError, InputBlockedError } from '../input/behavior.ts';
export type {
  InputPolicy,
  KeyDelayFn,
  InputReport,
  InputSent,
  InputOptions,
  InputCheckpoint,
  InputCleanupReport,
} from '../input/behavior.ts';
export { PresentationLease } from '../page/presentation.ts';
export type {
  PresentationLeaseLifecycle,
  PresentationLeaseReason,
  PresentationLeaseOptions,
  ResolvedPresentationLeaseOptions,
  PresentationScreencastOptions,
  PresentationReport,
} from '../page/presentation.ts';
export {
  IsolatedWorld,
  ObjectGroupScope,
  invalidateIsolatedWorlds,
} from '../page/isolated-world.ts';
export { IsolatedWorldPool, evaluateIsolated } from '../page/isolated-world-pool.ts';
export type {
  IsolatedWorldScope,
  IsolatedWorldVerification,
  IsolatedWorldEvent,
  IsolatedWorldEventInfo,
  IsolatedWorldObserver,
  IsolatedWorldOptions,
  IsolatedRunOptions,
  IsolatedEvaluateOptions,
  InvalidateIsolatedWorldsFilter,
  DiscoverClosedShadowRootsOptions,
  WithClosedShadowRootsOptions,
  ClosedShadowRootEntry,
  ClosedShadowDiscovery,
  BrowserClosedShadowLookup,
} from '../page/isolated-world.ts';
export type {
  IsolatedWorldPoolOptions,
  FrameEvaluationOutcome,
  EvaluateIsolatedOptions,
  WithClosedShadowRootsAllOptions,
} from '../page/isolated-world-pool.ts';
export { waitForFrame } from '../page/wait-for-frame.ts';
export type { WaitForFrameOptions, WaitForFrameResult } from '../page/wait-for-frame.ts';
export {
  parseDOMSnapshot,
  DOMSnapshotView,
  DOMSnapshotDocumentView,
  DOMSnapshotNodeView,
} from '../dom/snapshot.ts';
export type {
  DOMSnapshotRect,
  DOMSnapshotScale,
  ParseDOMSnapshotOptions,
} from '../dom/snapshot.ts';
export { getNodeEventListeners } from '../dom/listeners.ts';
export type {
  NodeEventListener,
  NodeEventListenerTarget,
  GetNodeEventListenersOptions,
} from '../dom/listeners.ts';
export { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
export type {
  ViewportRect,
  ScrollContainerInfo,
  ScrollContextInfo,
  InspectScrollContextTarget,
  InspectScrollContextOptions,
  HitTestPointOptions,
  HitTestResult,
} from '../dom/hit-test.ts';
export { setWindowState } from '../protocol/window.ts';
export type { WindowBoundsOptions } from '../protocol/window.ts';
export { isContextGone, isFrameGone } from '../protocol/errors.ts';
export type { EventHub, Listener, WaitOptions } from '../utils.ts';
export type { Protocol } from 'devtools-protocol';
