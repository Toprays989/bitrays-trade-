export type DeskExitExecutionTiming = {
  version: "desk-exit-execution-v1";
  requestId: string;
  decidedAt: number;
  targetMs: number;
  phasesMs: Record<string, number>;
  appDispatchedAt?: number;
  decisionToAppDispatchMs?: number;
  proxyDispatchedAt?: number;
  decisionToProxyDispatchMs?: number;
  verificationSource?: "PREPARED" | "REFRESHED";
  outcome?: "ACKNOWLEDGED" | "FAILED_OR_UNCERTAIN";
};

export function startDeskExitExecutionTiming(requestId: string) {
  const started = performance.now();
  const timing: DeskExitExecutionTiming = {
    version: "desk-exit-execution-v1", requestId, decidedAt: Date.now(),
    targetMs: 20, phasesMs: {},
  };
  return {
    timing,
    mark(phase: string) { timing.phasesMs[phase] = performance.now() - started; },
    dispatched(at: number) {
      timing.appDispatchedAt = at;
      timing.decisionToAppDispatchMs = performance.now() - started;
    },
    proxyDispatched(at: number | undefined) {
      // Application and proxy run on the same host clock. Never treat a missing
      // or backwards timestamp (including blocked requests) as a fast dispatch.
      if (at !== undefined && Number.isFinite(at) && at >= timing.decidedAt) {
        timing.proxyDispatchedAt = at;
        timing.decisionToProxyDispatchMs = at - timing.decidedAt;
      }
    },
  };
}
export type DeskExitExecutionTrace = ReturnType<typeof startDeskExitExecutionTiming>;
