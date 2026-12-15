import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

async function boundedDiagnostic(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('diagnostic exceeded 3s')), 3_000);
    })]);
  } finally { clearTimeout(timer); }
}

const appBinaryPath = process.env.ANGELBOT_DESKTOP_E2E_BINARY_PATH;
const replyExportProbe = process.env.ANGELBOT_DESKTOP_E2E_REPLY_EXPORT === '1';
const modelRecoveryProbe = Boolean(process.env.ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY);
const twoFileRecoveryProbe = Boolean(process.env.ANGELBOT_DESKTOP_E2E_TWO_FILE_RECOVERY);
const projectDeliveryProbe = Boolean(process.env.ANGELBOT_DESKTOP_E2E_PROJECT_DELIVERY);
const projectRestoreProbe = Boolean(process.env.ANGELBOT_DESKTOP_E2E_PROJECT_RESTORE);
const suite = process.env.ANGELBOT_DESKTOP_E2E_SUITE ?? 'journey';
const presentationSuite = suite === 'conversation-presentation' || suite === 'composer-queue';
if (!appBinaryPath || !path.isAbsolute(appBinaryPath)) {
  throw new Error('Run desktop E2E through python scripts/desktop_e2e.py; its isolated binary path is required.');
}
if (suite !== 'smoke' && suite !== 'journey' && suite !== 'library' && !presentationSuite) {
  throw new Error(`Unknown desktop E2E suite: ${suite}`);
}
const scenario = projectRestoreProbe ? 'project-restore'
  : projectDeliveryProbe ? 'project-delivery'
  : twoFileRecoveryProbe ? 'two-file-recovery'
  : presentationSuite || suite === 'library' ? suite
  : modelRecoveryProbe ? 'model-recovery'
  : replyExportProbe ? 'reply-export'
  : suite === 'smoke' ? 'desktop-smoke' : 'first-run';
// WDIO imports this config again in its worker, which inherits the launcher's environment.
const runDirectory = (process.env.ANGELBOT_WDIO_RUN_ID ||= randomUUID()).replace(/[^\w-]/g, '_');
const outputDir = path.join(process.cwd(), 'logs', 'runs', 'desktop-e2e', scenario, runDirectory);

export const config = {
  runner: 'local',
  specs: [`./specs/${scenario}.e2e.mjs`],
  outputDir,
  maxInstances: 1,
  capabilities: [{
    browserName: 'tauri',
    'tauri:options': { application: appBinaryPath },
    'wdio:tauriServiceOptions': {
      appBinaryPath,
      driverProvider: 'embedded',
      captureBackendLogs: true,
    },
  }],
  services: [['@wdio/tauri-service', {
    appBinaryPath,
    driverProvider: 'embedded',
    captureBackendLogs: true,
  }]],
  framework: 'mocha',
  reporters: ['spec'],
  logLevel: 'warn',
  async afterTest(test, _context, { passed, error, duration }) {
    if (passed || (scenario !== 'first-run' && scenario !== 'desktop-smoke')) return;
    const ci = process.env.GITHUB_ACTIONS === 'true';
    // A local failure receipt belongs only to the runner's isolated, scripted fixture.
    if (!ci && !(process.env.ANGELBOT_DESKTOP_E2E === '1' && process.env.ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT
      && path.isAbsolute(process.env.ANGELBOT_DESKTOP_E2E_DATA_DIR ?? ''))) return;
    const directory = ci ? path.join(process.cwd(), 'src-tauri', 'target', 'e2e', 'failure', suite,
      `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`.replace(/[^\w-]/g, '_')) : outputDir;
    const report = { suite, title: String(test.title).slice(0, 200), duration,
      error: String(error).slice(0, 1500), stack: error?.stack?.slice(0, 2000) };
    try {
      report.state = await boundedDiagnostic(browser.tauri.execute(async ({ core }) => {
        const clip = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;
        // Reloads clear window globals. Recover only the fixed synthetic
        // personal workspace, never enumerate other projects' conversations.
        const personalId = window.__angelbotE2ePersonalSessionId
          ?? (await core.invoke('get_workspaces')).find(item => item.kind === 'personal')?.activeSessionId;
        const ids = [...new Set([personalId, window.__angelbotE2eProjectSessionId])]
          .filter(id => typeof id === 'string').slice(0, 2);
        const sessions = [];
        for (const sessionId of ids) {
          try {
            const messages = await core.invoke('get_messages', { sessionId });
            sessions.push({ sessionId, messages: messages.slice(-5).map(message => ({
              role: message.role, createdAt: message.createdAt, content: clip(message.content, 1000),
              run: message.taskRun && { status: message.taskRun.status, resumable: message.taskRun.resumable,
                confirmation: message.taskRun.confirmationState },
              facts: message.taskFacts && { terminalReason: clip(message.taskFacts.terminal_reason, 100),
                contextSummary: clip(message.taskFacts.context_summary, 500),
                failedSteps: message.taskFacts.failed_steps?.slice(-3).map(step => clip(step, 500)) },
              calls: message.toolCalls?.slice(-3).map(call => ({ id: clip(call.id, 128), name: clip(call.name, 100) })),
              results: message.toolResults?.slice(-3).map(result => ({ callId: clip(result.callId, 128),
                success: result.success, confirmation: result.confirmationStatus, output: clip(result.output, 500) })),
            })) });
          } catch (failure) { sessions.push({ sessionId, error: String(failure).slice(0, 500) }); }
        }
        return { sessions, visibleConversation: document.querySelector('.messages')?.textContent?.slice(-4000) };
      }));
    } catch (failure) { report.diagnosticsError = String(failure).slice(0, 500); }
    try {
      await mkdir(directory, { recursive: true });
      try { await boundedDiagnostic(browser.saveScreenshot(path.join(directory, 'page.png'))); }
      catch (failure) { report.screenshotError = String(failure).slice(0, 500); }
      await writeFile(path.join(directory, 'failure.json'), JSON.stringify(report, null, 2), 'utf8');
    } catch (failure) { report.artifactError = String(failure).slice(0, 500); }
    if (ci || report.artifactError) console.error('Synthetic desktop failure evidence:', JSON.stringify(report));
    else console.error('Synthetic desktop failure evidence:', path.join(directory, 'failure.json'));
    // Evidence collection must never replace the original test failure.
  },
  // The outer journey budget includes setup and the independent delegated-review loop.
  mochaOpts: {
    ui: 'bdd',
    bail: suite === 'journey' && !(replyExportProbe || modelRecoveryProbe || projectRestoreProbe),
    timeout: projectRestoreProbe ? 600_000
      : replyExportProbe || modelRecoveryProbe || presentationSuite ? 300_000 : suite === 'smoke' ? 60_000 : 90_000,
  },
};
