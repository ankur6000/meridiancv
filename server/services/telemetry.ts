export const runtimeTelemetry = {
  geminiRequests: 0,
  grokRequests: 0,
  rateLimitHits: 0,
  cacheHits: 0,
  cacheMisses: 0,
  auditRuns: 0,
  auditLatencyTotalMs: 0,
  parserAttempts: 0,
  parserFailures: 0,
};

export function telemetrySnapshot() {
  return {
    ...runtimeTelemetry,
    averageAuditLatencyMs: runtimeTelemetry.auditRuns ? Math.round(runtimeTelemetry.auditLatencyTotalMs / runtimeTelemetry.auditRuns) : 0,
    cacheHitRate: runtimeTelemetry.cacheHits + runtimeTelemetry.cacheMisses ? Math.round(runtimeTelemetry.cacheHits / (runtimeTelemetry.cacheHits + runtimeTelemetry.cacheMisses) * 100) : 0,
  };
}
