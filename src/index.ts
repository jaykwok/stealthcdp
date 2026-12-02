export { Browser } from './browser/browser.ts';
export type { ConnectOptions, AttachPolicy } from './browser/browser.ts';
export { BrowserContext } from './browser/context.ts';
export { TabScope, type TabScopeCloseResult } from './browser/tab-scope.ts';
export type {
  ClearSiteDataOptions,
  ClearSiteDataResult,
  ContextOptions,
  RestoreStorageOptions,
  SavedStorageState,
  SiteDataType,
  StorageState,
  StorageStateOptions,
} from './browser/context.ts';
export type { IndexedDBDatabase, IndexedDBIndex, IndexedDBStore } from './browser/indexeddb.ts';
export {
  encryptState,
  decryptState,
  isEncryptedState,
  type StateKey,
} from './browser/state-crypto.ts';
export { findExecutable, acquireProfileLock, AGENT_ARGS } from './browser/launcher.ts';
export type {
  BrowserChannel,
  BrowserProcess,
  FindExecutableOptions,
  LaunchOptions,
  ProfilePreparation,
} from './browser/launcher.ts';
export { updateProfileSettings } from './browser/profile.ts';
export type { ProfileSettings, ProfileSettingsUpdate } from './browser/profile.ts';
export { ReleaseUncertainError } from './browser/guardian.ts';
export { getStartupDiagnostics } from './browser/startup.ts';
export type {
  StartupStage,
  StartupDiagnostics,
  StartupProcessDiagnostics,
} from './browser/startup.ts';
export { XvfbSession } from './optional/xvfb.ts';
export type { XvfbOptions, XvfbStartOptions } from './optional/xvfb.ts';
export { resolveProxyEnvironment } from './optional/native-environment.ts';
export type { NativeEnvironment, ProxyEnvironmentOptions } from './optional/native-environment.ts';
export { ProxyForwarder } from './optional/proxy.ts';
export { Download } from './browser/download.ts';
export { Tab } from './page/tab.ts';
export type { Environment, TabNavigationEvent, WindowBoundsOptions } from './page/tab.ts';
export type {
  DiagnoseEnvironmentOptions,
  EnvironmentDiagnostics,
  AlignEnvironmentOptions,
  EnvironmentVerification,
  GeoIPResolver,
  GeoIPResult,
  Observation,
} from './page/diagnostics.ts';
export type {
  EnvironmentReport,
  NavigatorSnapshot,
  DocumentEnvironment,
  InspectEnvironmentOptions,
} from './page/environment.ts';
export { Frame, JSHandle } from './page/frames.ts';
export type { EvaluateOptions, World, EvaluationInput, LoadState } from './page/frames.ts';
export { isContextGone } from './page/execution-context.ts';
export { isFrameGone } from './protocol/errors.ts';
export type { NavigationOptions } from './page/navigation.ts';
export { Network, Route } from './page/network.ts';
export type { Response, FailedRequest } from './page/network.ts';
export {
  Element,
  type ClearStrategy,
  type DragMode,
  type DragOptions,
  type FillCadence,
  type FillChunkOptions,
  type FillOptions,
  type FillPolicyCadence,
  type SetCheckedResult,
  type TypeOptions,
  type ElementEvaluateOptions,
} from './dom/element.ts';
export type { FetchOptions, FetchResponse } from './page/fetch.ts';
export { Locator } from './dom/locator.ts';
export type {
  LocatorFilter,
  LocatorQueryOptions,
  LocatorWaitState,
  LocatorWaitOptions,
} from './dom/locator.ts';
export type { Selector, RoleSelector, QueryOptions } from './dom/query.ts';
export { Mouse, Keyboard } from './input/input.ts';
export type {
  ComposeOptions,
  KeyboardSegmentContext,
  KeyboardTypeOptions,
  MouseWheelNotchContext,
  MouseWheelOptions,
} from './input/input.ts';
export { InputActionError, InputBlockedError } from './input/behavior.ts';
export type {
  InputBehavior,
  InputCoordinator,
  InputPolicy,
  KeyDelayFn,
  InputReport,
  InputSent,
  InputOptions,
  InputCheckpoint,
  InputCleanupReport,
} from './input/behavior.ts';
export type { Composition, CompositionSelection, CompositionOptions } from './input/composition.ts';
export type {
  InputScope,
  InputScopeOptions,
  InputScopeRunOptions,
  ScopedInput,
} from './input/scope.ts';
export type {
  PresentationLease,
  PresentationLeaseLifecycle,
  PresentationLeaseReason,
  PresentationLeaseOptions,
  ResolvedPresentationLeaseOptions,
  PresentationScreencastOptions,
  PresentationReport,
} from './page/presentation.ts';
export { SessionEndedError } from './protocol/connection.ts';
export type {
  Connection,
  Session,
  TargetSession,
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
} from './protocol/connection.ts';
export type { EventHub, Listener, WaitOptions } from './utils.ts';
export * from './errors.ts';
export type { Protocol } from 'devtools-protocol';
