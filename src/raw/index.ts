export { Connection, Session, TargetSession, SessionEndedError } from '../protocol/connection.ts';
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
  EndReason,
  SessionEndReason,
  ConnectionObserver,
  ResponseObservation,
  PerformanceObservation,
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
export { PresentationLease, createPresentationLease } from '../page/presentation.ts';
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
  IsolatedWorldPool,
  ObjectGroupScope,
  createIsolatedWorld,
  createIsolatedWorldPool,
  createObjectGroup,
  discoverClosedShadowRoots,
  evaluateIsolated,
  evaluateAcrossFrames,
  invalidateIsolatedWorlds,
  withClosedShadowRoots,
  withClosedShadowRootsAcrossFrames,
} from '../page/isolated-world.ts';
export type {
  IsolatedWorldScope,
  IsolatedWorldVerification,
  IsolatedWorldEvent,
  IsolatedWorldEventInfo,
  IsolatedWorldObserver,
  IsolatedWorldOptions,
  IsolatedRunOptions,
  IsolatedEvaluateOptions,
  IsolatedCallOnNodesOptions,
  SyncNodeCallResult,
  NodeCallResult,
  IsolatedWorldPoolOptions,
  FrameEvaluationOutcome,
  EvaluateAcrossFramesOptions,
  EvaluateIsolatedOptions,
  InvalidateIsolatedWorldsFilter,
  DiscoverClosedShadowRootsOptions,
  WithClosedShadowRootsOptions,
  WithClosedShadowRootsAllOptions,
  WithClosedShadowRootsAcrossFramesOptions,
  ClosedShadowRootEntry,
  ClosedShadowDiscovery,
  BrowserClosedShadowLookup,
} from '../page/isolated-world.ts';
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
export { setWindowState } from '../page/tab.ts';
export type { WindowBoundsOptions } from '../page/tab.ts';
export { isContextGone } from '../page/execution-context.ts';
export { isFrameGone } from '../protocol/errors.ts';
export type { EventHub, Listener, WaitOptions } from '../utils.ts';
export type { Protocol } from 'devtools-protocol';
