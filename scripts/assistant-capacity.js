#!/usr/bin/env node
'use strict';

// scripts/assistant-capacity.js — live capacity report for the #52 assistant.
//
// Profiles this machine (CPU/RAM/GPU/container runtime), assigns a model from
// the catalog, probes installed Ollama models when the endpoint is reachable,
// and prints the options / missing / improvements report. Read-only: it never
// downloads models or changes configuration.
//
// Usage: node scripts/assistant-capacity.js [ollama-base-url] [--json]
// Env:   OLLAMA_BASE_URL (default http://127.0.0.1:11434).
// Exit code 1 only on internal errors; a "nothing fits" report is exit 0.

const { createAssistantCapacity } = require('../server/assistantCapacity.js');

function fmtGiB(bytes) {
  return (bytes / 1e9).toFixed(1) + ' GB';
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const baseUrl = args.find((arg) => !arg.startsWith('--'))
    || process.env.OLLAMA_BASE_URL
    || 'http://127.0.0.1:11434';
  const contextRaw = Number(process.env.OLLAMA_CONTEXT_LENGTH);
  const contextCeiling = Number.isFinite(contextRaw) && contextRaw > 0 ? contextRaw : 8192;

  const capacity = createAssistantCapacity({ fetchImpl: globalThis.fetch });
  const profile = await capacity.profileSystemAsync();
  const assignment = capacity.assignModel(profile, { contextCeiling });
  const ollama = await capacity.checkOllama(baseUrl);
  const budget = profile.gpu && profile.gpu.freeBytes > 0
    ? profile.gpu.freeBytes
    : profile.memoryBudgetBytes;
  const probes = await capacity.probeInstalledModels({
    ollama, baseUrl, budgetBytes: budget, maxModels: 4
  });
  const report = capacity.buildReport({ profile, assignment, ollama, probes });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('NodeDeck assistant capacity report');
  console.log('==================================');
  console.log('CPU:     ' + profile.cpu.cores + ' cores - ' + profile.cpu.model);
  console.log('RAM:     ' + fmtGiB(profile.ram.totalBytes) + ' total, '
    + fmtGiB(profile.ram.availableBytes) + ' available'
    + (profile.ram.limitBytes ? ' (container limit ' + fmtGiB(profile.ram.limitBytes) + ')' : ''));
  console.log('GPU:     ' + (profile.gpu
    ? profile.gpu.name + ' - ' + fmtGiB(profile.gpu.totalBytes) + ' ('
      + fmtGiB(profile.gpu.freeBytes) + ' free, ' + profile.gpu.vendor + ')'
    : 'none detected'));
  console.log('Runtime: ' + (profile.container.inDocker
    ? 'container (' + profile.container.evidence.join(', ') + ')'
    : 'host'));
  console.log('Ollama:  ' + (ollama.configured
    ? (ollama.reachable
      ? 'reachable at ' + baseUrl + ', ' + ollama.models.length + ' models installed'
      : 'NOT reachable at ' + baseUrl + ' (' + (ollama.error || 'error') + ')')
    : 'not configured'));
  console.log('');
  console.log('Tier: ' + report.tier);
  if (report.recommendation) {
    const r = report.recommendation;
    console.log('Recommended model: ' + r.name + ' (' + r.paramsB + 'B, ~'
      + fmtGiB(r.weightBytes) + ' weights) - ' + (r.device === 'gpu' ? 'GPU' : 'CPU')
      + ' at ' + r.context + ' context, ~' + fmtGiB(r.totalBytes) + ' total');
  } else {
    console.log('Recommended model: none - no catalog model fits the available memory.');
  }
  console.log('Suggested maxToolCalls: ' + report.maxToolCalls);
  console.log('');
  console.log('Options:');
  for (const option of report.options) {
    const fit = option.fits
      ? option.fits.context + ' ctx on ' + option.fits.device
      : 'does not fit';
    console.log('  ' + option.name.padEnd(20)
      + (option.installed ? 'installed    ' : 'not installed')
      + ' ' + fit.padEnd(18)
      + (option.recommended ? '<- recommended' : ''));
  }
  console.log('');
  if (report.missing.length) {
    console.log('Missing:');
    for (const line of report.missing) console.log('  - ' + line);
    console.log('');
  }
  if (report.improvements.length) {
    console.log('Improvements:');
    for (const line of report.improvements) console.log('  - ' + line);
    console.log('');
  }
  if (report.notes.length) {
    console.log('Notes:');
    for (const line of report.notes) console.log('  - ' + line);
    console.log('');
  }
  console.log('Findings:');
  for (const finding of report.findings) {
    console.log('  [' + finding.status + '/' + finding.severity + '] '
      + finding.id + ': ' + finding.summary);
  }
}

main().catch((error) => {
  console.error('capacity report failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});