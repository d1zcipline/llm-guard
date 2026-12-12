import { configHashOf } from './config.js';

export { configHashOf };

// One diagnosis shared by the agent tool, the CLI and the UI; pure so every case is testable without DSH.
// health: probeGuard result (null = nothing answers, {foreign} = unauthenticated, {guard,mode,version} = verified).
// configHash: configHashOf(the file on disk) — differs from health.configHash when the file was edited after start.
// accountRoutes/deepseekBaseUrl are the DeepSeek Account hazards: it must stay direct, so any override is an error.
export function doctorFindings({ health, cfg, routes, configError, configHash, accountRoutes = [], deepseekBaseUrl = false }) {
  const findings = [];
  const guarded = (routes ?? []).filter(r => r.guarded);
  if (configError) findings.push({ severity: 'error', code: 'config', message: String(configError) });
  if (health?.foreign) {
    findings.push({ severity: 'error', code: 'foreign-port', message: `port ${cfg?.port} answers but is not an authenticated llm-guard`, remedy: 'stop the foreign process or change port in config.json' });
  } else if (!health?.guard) {
    if (guarded.length) findings.push({ severity: 'error', code: 'fail-closed', message: `${guarded.length} route(s) point at the guard but it is not running; protected requests fail`, remedy: 'enable the plugin or run make start, or remove the baseURL overrides' });
    else findings.push({ severity: 'info', code: 'stopped', message: 'guard is not running and no route points at it', remedy: 'enable the plugin to start protecting traffic' });
  } else {
    if (!guarded.length) findings.push({ severity: 'warn', code: 'unprotected', message: 'guard is running but no provider route points at it; traffic is NOT masked', remedy: 'Settings → Models → provider → Edit → Customized settings → Base URL → the guard URL' });
    if (health.mode === 'audit') findings.push({ severity: 'warn', code: 'audit-mode', message: 'guard runs in audit mode: traffic is logged but NOT masked', remedy: 'set mode=mask in config.json and restart the proxy' });
    if (cfg && health.mode !== cfg.mode) findings.push({ severity: 'error', code: 'mode-mismatch', message: `guard runs mode=${health.mode} but config asks mode=${cfg.mode}`, remedy: 'restart the guard with the configured mode' });
    // config.json is read once at startup: an edit that is not a mode change otherwise applies silently never.
    if (configHash && health.configHash && health.configHash !== configHash) {
      findings.push({ severity: 'warn', code: 'config-drift', message: 'config.json changed after the guard started; the running proxy still uses the previous settings', remedy: 'restart the proxy to apply (Pi: /guard restart; DSH: toggle the plugin or make start); the vault is cleared' });
    }
  }
  findings.push(...accountFindings({ accountRoutes, deepseekBaseUrl }));
  return findings;
}

// Account hazards are independent of guard health: they must surface even when the guard cannot be verified.
export function accountFindings({ accountRoutes = [], deepseekBaseUrl = false } = {}) {
  const findings = [];
  if (accountRoutes.length) {
    findings.push({
      severity: 'error',
      code: 'account-guard-override',
      message: 'the DeepSeek Account route has a baseURL override: ' + accountRoutes.map(r => r.route).join(', ') + '; account traffic must go direct',
      remedy: 'remove baseURL from the DeepSeek Account row (it is not guarded)',
    });
  }
  if (deepseekBaseUrl) {
    findings.push({
      severity: 'error',
      code: 'account-env-override',
      message: 'DEEPSEEK_BASE_URL is set; it moves both the API and the Account route and breaks DeepSeek Account',
      remedy: 'unset DEEPSEEK_BASE_URL; point only the llm-deepseek API row at the guard',
    });
  }
  return findings;
}

// The one state worth calling "protected": a verified mask-mode guard behind at least one provider route.
export function protectedState(health, routes) {
  return health?.guard === true && health.mode === 'mask' && (routes ?? []).some(r => r.guarded);
}
