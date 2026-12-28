interface CrashState {
  inspectorCount: number;
  targetCount: number;
  generation: number;
  watermarks: Map<number, number>;
}

/**
 * @internal Tracks per-session crash generations pairing Chrome's two independent crash channels
 * (`Inspector.targetCrashed` on the page session and `Target.targetCrashed` on browser root)
 * alongside root `Target.setDiscoverTargets` discovery transitions. Each distinct crash advances
 * `generation` once and records its pre-crash request watermark so a lagging second notification
 * (even after recovery commits) never retires new requests or cancels a recovery navigation.
 */
export class CrashStateTracker {
  private readonly crashStates = new Map<string, CrashState>();
  /** Last confirmed root `Target.setDiscoverTargets` state (`undefined` if never confirmed). */
  private targetDiscovery?: boolean;
  /** Request ID of the highest-seq confirmed root `Target.setDiscoverTargets` reply. */
  private targetDiscoveryConfirmedSeq = 0;
  /**
   * In-flight root `Target.setDiscoverTargets({ discover: true })` request IDs mapped to an
   * optional deferred disable boundary (`firstConfirmedEnableAfterThis`, or `undefined` when no
   * confirmed disable is waiting on this candidate). Strictly 1 entry per unanswered enable.
   */
  private readonly inFlightDiscoverEnables = new Map<number, number | undefined>();
  /**
   * In-flight root `Target.setDiscoverTargets({ discover: false })` commands mapped to the
   * earliest confirmed `discover: true` request ID after each (`Infinity` if none yet).
   * Strictly 1 entry per unanswered disable.
   */
  private readonly inFlightDiscoverDisables = new Map<number, number>();

  onDiscoverTargetsSent(id: number, discover: boolean): void {
    if (discover) {
      const hasEarlierCandidate = [...this.inFlightDiscoverEnables.keys()].some(
        (seq) => seq > this.targetDiscoveryConfirmedSeq,
      );
      if (this.targetDiscovery !== true && !hasEarlierCandidate) {
        this.reconcileUnpairedRootCrashes(id);
        this.inFlightDiscoverEnables.set(id, Infinity);
      } else {
        this.inFlightDiscoverEnables.set(id, undefined);
      }
    } else {
      this.inFlightDiscoverDisables.set(id, Infinity);
    }
  }

  onDiscoverTargetsReply(id: number, discover: boolean, isError: boolean): void {
    if (discover) {
      const deferBoundary = this.inFlightDiscoverEnables.get(id);
      this.inFlightDiscoverEnables.delete(id);
      if (!isError) {
        if (id > this.targetDiscoveryConfirmedSeq) {
          this.targetDiscoveryConfirmedSeq = id;
          this.targetDiscovery = true;
        }
        for (const [disableSeq, firstConfirmed] of this.inFlightDiscoverDisables) {
          if (id > disableSeq && id < firstConfirmed) {
            this.inFlightDiscoverDisables.set(disableSeq, id);
          }
        }
        for (const [enableSeq, bound] of this.inFlightDiscoverEnables) {
          if (bound !== undefined && id > enableSeq && id < bound) {
            this.inFlightDiscoverEnables.set(enableSeq, id);
          }
        }
        if (deferBoundary !== undefined) {
          this.reconcileUnpairedRootCrashes(id);
        }
      } else if (deferBoundary !== undefined) {
        const nextPending = this.minPendingEnableAfter(id);
        this.reconcileUnpairedRootCrashes(Math.min(deferBoundary, nextPending));
        if (nextPending < deferBoundary) {
          this.attachDeferredDisable(nextPending, deferBoundary);
        }
      }
    } else {
      const firstConfirmed = this.inFlightDiscoverDisables.get(id) ?? Infinity;
      this.inFlightDiscoverDisables.delete(id);
      if (!isError) {
        if (id > this.targetDiscoveryConfirmedSeq) {
          this.targetDiscoveryConfirmedSeq = id;
          this.targetDiscovery = false;
        }
        const minPending = this.minPendingEnableAfter(id);
        this.reconcileUnpairedRootCrashes(Math.min(firstConfirmed, minPending));
        if (minPending < firstConfirmed) {
          this.attachDeferredDisable(minPending, firstConfirmed);
        }
      }
    }
  }

  /**
   * `Inspector.targetCrashed` and `Page.frameNavigated` are FIFO-ordered on the same session: once
   * a new main document commits, any earlier lone `Target.targetCrashed` cannot have a lagging
   * `Inspector.targetCrashed` arrive later, whereas an unpaired `Inspector.targetCrashed` may
   * still receive a late root `Target.targetCrashed` and must keep its watermark.
   */
  onMainFrameNavigated(sessionId: string): void {
    const state = this.crashStates.get(sessionId);
    if (state && state.inspectorCount < state.targetCount) {
      for (let gen = state.inspectorCount + 1; gen <= state.targetCount; gen++) {
        state.watermarks.delete(gen);
      }
      state.inspectorCount = state.targetCount;
    }
  }

  /**
   * Pairs the session-level (`Inspector.targetCrashed`) and browser-level (`Target.targetCrashed`)
   * channels per crash generation so a lagging second notification never cancels recovered requests.
   */
  recordCrash(
    sessionId: string,
    source: 'inspector' | 'target',
    currentRequestSeq: number,
  ): { isNewCrash: boolean; watermark: number } {
    let state = this.crashStates.get(sessionId);
    if (!state) {
      state = { inspectorCount: 0, targetCount: 0, generation: 0, watermarks: new Map() };
      this.crashStates.set(sessionId, state);
    }
    const seq = source === 'inspector' ? ++state.inspectorCount : ++state.targetCount;
    const isNewCrash = seq > state.generation;
    let watermark: number;
    if (isNewCrash) {
      state.generation = seq;
      watermark = currentRequestSeq;
      const hasNewerEnableInFlight = [...this.inFlightDiscoverEnables.keys()].some(
        (enableSeq) => enableSeq > this.targetDiscoveryConfirmedSeq,
      );
      if (source === 'inspector' && this.targetDiscovery === false && !hasNewerEnableInFlight) {
        state.targetCount = seq;
      } else {
        state.watermarks.set(seq, watermark);
        while (state.watermarks.size > 16) {
          const oldest = state.watermarks.keys().next().value;
          if (oldest === undefined) break;
          state.watermarks.delete(oldest);
        }
      }
    } else {
      watermark = state.watermarks.get(seq) ?? 0;
      state.watermarks.delete(seq);
    }
    return { isNewCrash, watermark };
  }

  deleteSession(sessionId: string): void {
    this.crashStates.delete(sessionId);
  }

  clear(): void {
    this.crashStates.clear();
    this.targetDiscovery = undefined;
    this.targetDiscoveryConfirmedSeq = 0;
    this.inFlightDiscoverEnables.clear();
    this.inFlightDiscoverDisables.clear();
  }

  private minPendingEnableAfter(seq: number): number {
    let min = Infinity;
    for (const enableSeq of this.inFlightDiscoverEnables.keys()) {
      if (enableSeq > seq && enableSeq < min) min = enableSeq;
    }
    return min;
  }

  private attachDeferredDisable(enableSeq: number, firstConfirmed: number): void {
    const prev = this.inFlightDiscoverEnables.get(enableSeq);
    if (prev === undefined || firstConfirmed < prev) {
      this.inFlightDiscoverEnables.set(enableSeq, firstConfirmed);
    }
  }

  private reconcileUnpairedRootCrashes(beforeSeq = Infinity): void {
    for (const state of this.crashStates.values()) {
      while (state.targetCount < state.inspectorCount) {
        const nextGen = state.targetCount + 1;
        const wm = state.watermarks.get(nextGen);
        if (wm !== undefined && wm >= beforeSeq) break;
        state.watermarks.delete(nextGen);
        state.targetCount = nextGen;
      }
    }
  }
}
