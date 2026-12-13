'use strict';

// Probe scheduler: ticks every 5 seconds, probes only services whose interval
// has elapsed, batches probes at MAX_PARALLEL_PROBES concurrency, persists
// samples through the store, and exposes worker readiness/metrics. Cycle
// errors are logged, never thrown — a bad cycle must not kill the process.

const MAX_PARALLEL_PROBES = 8;
const TICK_MS = 5_000;

function createScheduler(options) {
  // Issue #30: onCycleComplete(serviceIds) runs after each probe cycle with
  // the ids whose samples were persisted; its failures are contained here so
  // rule evaluation/notification problems never kill probe scheduling.
  const { store, probeFn, tickMs = TICK_MS, batchSize = MAX_PARALLEL_PROBES, onCycleComplete = null } = options;
  let services = [];
  let timer = null;
  // Readiness lifecycle: idle -> starting -> ready -> stopped.
  let state = 'idle';
  let cycleRunning = false;
  let currentCycle = null;
  let activeController = null;
  let inFlight = 0;
  let failures = 0;
  let postCycleFailures = 0;
  let cycles = 0;
  let lastCycleMs = null;
  let lastCycleAt = null;

  function isDue(service, latest) {
    const previous = latest[service.id];
    const checkedAt = previous ? Date.parse(previous.checkedAt) : NaN;
    return !Number.isFinite(checkedAt) || Date.now() - checkedAt >= service.intervalMs;
  }

  function runCycle() {
    if (state === 'stopped') return Promise.resolve();
    if (currentCycle) return currentCycle;

    const cycle = (async () => {
      const startedAt = Date.now();
      const controller = new AbortController();
      activeController = controller;
      try {
        const latest = store.latestSamples();
        const due = services.filter((service) => isDue(service, latest));
        // Collect the services whose samples were persisted this cycle so the
        // post-cycle hook evaluates only affected services.
        const recordedServiceIds = [];
        // Keep probes concurrent enough for larger dashboards without allowing
        // an unbounded fan-out against the monitored network.
        for (let i = 0; i < due.length; i += batchSize) {
          if (controller.signal.aborted) break;
          await Promise.all(due.slice(i, i + batchSize).map(async (service) => {
            inFlight += 1;
            try {
              const sample = await probeFn(service, controller.signal);
              store.recordSample(service.id, sample);
              recordedServiceIds.push(service.id);
            } catch (error) {
              failures += 1;
              console.error('[NodeDeck] probe failed:', service.id + ':', error.message);
            } finally {
              inFlight -= 1;
            }
          }));
        }
        // A rule-evaluation or notification failure must never terminate
        // probe scheduling — contain it and count it.
        if (typeof onCycleComplete === 'function' && recordedServiceIds.length > 0) {
          try {
            await onCycleComplete(recordedServiceIds);
          } catch (error) {
            postCycleFailures += 1;
            console.error('[NodeDeck] post-cycle rule evaluation failed:', error.message);
          }
        }
        cycles += 1;
        lastCycleMs = Date.now() - startedAt;
        lastCycleAt = new Date().toISOString();
      } catch (error) {
        failures += 1;
        console.error('[NodeDeck] probe cycle failed:', error.message);
      } finally {
        activeController = null;
        if (state === 'starting') state = 'ready';
      }
    })();

    currentCycle = cycle;
    // Clear only after this exact cycle settles; a later cycle must not be
    // cleared by an earlier promise's completion handler.
    const clearCycle = () => {
      if (currentCycle === cycle) currentCycle = null;
    };
    cycle.then(clearCycle, clearCycle);
    return cycle;
  }

  function setServices(next) {
    services = Array.isArray(next) ? next : [];
  }

  function start() {
    if (timer) return;
    state = 'starting';
    timer = setInterval(() => { void runCycle(); }, tickMs);
    timer.unref();
    void runCycle();
  }

  // Stop ticking, abort any in-flight probes and settle the running cycle.
  function stop() {
    state = 'stopped';
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeController) activeController.abort();
    return currentCycle || Promise.resolve();
  }

  function metrics() {
    return {
      ready: state === 'ready',
      cycles,
      lastCycleMs,
      lastCycleAt,
      inFlight,
      failures,
      postCycleFailures
    };
  }

  return { setServices, start, stop, metrics };
}

module.exports = { createScheduler, MAX_PARALLEL_PROBES, TICK_MS };