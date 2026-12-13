'use strict';

// Issue #47: the post-probe processing pipeline, shared by the scheduler's
// onCycleComplete hook and the manual 'probe.now' action so both paths have
// identical semantics:
//   1. derive incidents for ONLY the services whose samples were persisted,
//   2. evaluate event rules for those services,
//   3. drain the notification outbox.
// Each stage is failure-isolated and logged: a notification failure must never
// undo already-persisted probe samples or kill the caller (scheduler cycle or
// action invocation). Repeated runs over the same samples stay idempotent —
// incident derivation and rule firings deduplicate via persisted state.

module.exports = {
  createPostCyclePipeline: function createPostCyclePipeline(deps) {
    const {
      incidents,
      ruleEngine,
      notifier,
      logger = console,
      dispatchBatch = 10
    } = deps || {};

    async function run(serviceIds) {
      if (!Array.isArray(serviceIds) || serviceIds.length === 0) return;
      try {
        incidents.derive(serviceIds);
      } catch (error) {
        logger.error('[NodeDeck] post-probe incident derivation failed:', error.message);
      }
      try {
        ruleEngine.evaluate({ serviceIds });
      } catch (error) {
        logger.error('[NodeDeck] post-probe rule evaluation failed:', error.message);
      }
      try {
        await notifier.dispatchOnce(dispatchBatch);
      } catch (error) {
        logger.error('[NodeDeck] post-probe notification dispatch failed:', error.message);
      }
    }

    return { run };
  }
};
