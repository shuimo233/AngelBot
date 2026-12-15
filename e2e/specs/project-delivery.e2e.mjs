import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

const phase = process.env.ANGELBOT_DESKTOP_E2E_PROJECT_DELIVERY;
const { project, other, report, requests, evidence } = JSON.parse(process.env.ANGELBOT_DESKTOP_E2E_DELIVERY_FIXTURE);
const main = '报表项目 A';
const alternate = '报表项目 B';
const ipc = (command, args = {}) => browser.tauri.execute(({ core }, name, params) => core.invoke(name, params), command, args);
const snapshots = () => browser.saveScreenshot(join(evidence, phase + '-failed.png'));

// getText() also sees text behind a drawer. Verify the actual pointer target
// at the receipt before retaining a screenshot of what the user can see.
async function reveal(element) {
  await browser.execute(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }), element);
  let point;
  await browser.waitUntil(async () => {
    point = await browser.execute(el => {
      const { left, top, width, height } = el.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return { ready: !!hit && width > 0 && height > 0 && el.contains(hit), left, top, width, height,
        connected: el.isConnected, target: el.outerHTML.slice(0, 180), hit: hit?.outerHTML.slice(0, 180) };
    }, element);
    return point.ready;
  }, { timeout: 5000 }).catch(cause => {
    throw new Error('The requested control is covered or outside the viewport: ' + JSON.stringify(point), { cause });
  });
}

async function choose(name) {
  const current = await browser.$('.chat-header-session-title');
  if (await current.isDisplayed() && await current.getText() === name) return;
  const menu = await browser.$('[aria-label="打开菜单"]');
  if (await menu.isDisplayed()) await menu.click();
  const switcher = await browser.$('[aria-label="快速切换"]');
  await switcher.waitForDisplayed({ timeout: 15_000 });
  await switcher.click();
  const input = await browser.$('#command-palette-input');
  await input.setValue('报表项目');
  const options = await browser.$('#command-palette-results');
  const selectedName = () => options.$('[aria-selected="true"] .command-item-label').getText();
  await browser.waitUntil(async () => (await options.$$('[role="option"]')).length === 2,
    { timeout: 5000, timeoutMsg: 'Both report projects should be available to the keyboard' });
  if (await selectedName() !== name) await browser.keys(['ArrowDown']);
  assert.equal(await selectedName(), name);
  await browser.keys(['Enter']);
  await browser.waitUntil(async () => {
    const selected = await browser.$('.chat-header-session-title');
    return await selected.isDisplayed() && await selected.getText() === name;
  }, { timeout: 10_000, timeoutMsg: 'Could not select ' + name });
}

const rowFor = id => browser.$('[data-conversation-message-id="' + id + '"]');
const userMessages = messages => messages.filter(row => row.role === 'user').map(row => row.content);
function readReceipts(rows) {
  return Object.fromEntries(Object.keys(requests).map(mode => {
    const callId = 'delivery-' + mode;
    const matches = rows.flatMap(row => (row.toolResults ?? []).filter(result => result.callId === callId)
      .map(result => ({ row, result })));
    assert.equal(matches.length, 1, callId + ' receipt count');
    const [{ row, result }] = matches;
    const raw = result.output.slice(result.output.indexOf('{'));
    const { code, exit_code: exitCode } = JSON.parse(raw);
    assert.equal(code, { success: 'COMMAND_EXITED', failure: 'COMMAND_FAILED', unknown: 'RESULT_UNKNOWN' }[mode]);
    assert.equal(exitCode, { success: 0, failure: 7, unknown: null }[mode]);
    return [mode, { callId, messageId: row.id, taskId: row.taskRun.id, code, exitCode }];
  }));
}

async function openReport(messageId, fromReplyText = false) {
  const row = await rowFor(messageId);
  const files = await row.$('[aria-label="本次交付文件"]');
  await files.waitForDisplayed({ timeout: 12_000, timeoutMsg: 'No result list on the report reply' });
  const links = await files.$$('[aria-label^="在工作台中定位 "]');
  assert.equal(links.length, 1);
  assert.equal(await links[0].getAttribute('aria-label'), '在工作台中定位 ' + report);
  const opener = fromReplyText ? await row.$('label.reply-file-reference') : links[0];
  if (fromReplyText) {
    assert.equal(await opener.getText(), '打开周报');
    assert.equal(await opener.getAttribute('for'), await links[0].getAttribute('id'));
  }
  await reveal(opener);
  await opener.click();
  const preview = await browser.$('.file-preview');
  await preview.waitForDisplayed({ timeout: 10_000 });
  await browser.waitUntil(async () => {
    const content = await preview.getText();
    return content.includes('本周报告') && content.includes('合计 62。') && !content.includes('其他项目专用内容');
  }, { timeout: 10_000, timeoutMsg: 'Report body did not match the requested project' });
  return preview;
}

async function openFilteredReport() {
  const back = await browser.$('button.right-panel-back');
  if (await back.isDisplayed()) await back.click();
  else await browser.$('button[aria-label="关闭文件预览"]').click();
  const filter = await browser.$('[aria-label="筛选已读取的文件"]');
  await filter.setValue('weekly.md');
  await browser.$('[aria-label="筛选结果"] .file-item').waitForDisplayed();
  await browser.keys(['ArrowDown']);
  assert.equal(await browser.execute(() => document.activeElement?.getAttribute('title')), report);
  // The embedded driver dispatches DOM key events without the browser's
  // native Enter-to-click default. Activate the same focused file button.
  const match = await browser.$('[aria-label="筛选结果"] .file-item');
  assert.equal(await match.getAttribute('title'), report);
  await reveal(match);
  await match.click();
  await browser.waitUntil(async () => (await browser.$('.file-preview').getText()).includes('合计 62。'),
    { timeout: 5000, timeoutMsg: 'Expected the selected report to open from the filtered file list' });
}

async function reportColumnsAreVisible() {
  return browser.execute(() => {
    const chat = document.querySelector('.chat-area');
    const preview = document.querySelector('.workbench-file-layout .file-preview');
    const index = document.querySelector('.workbench-file-layout .workbench-file-browser');
    if (!chat || !preview || !index || getComputedStyle(chat).visibility !== 'visible') return false;
    const content = preview.getBoundingClientRect();
    const files = index.getBoundingClientRect();
    return content.width > 0 && files.width > 0 && Math.abs(content.top - files.top) < 2
      && chat.getBoundingClientRect().left < content.left && content.right <= files.left + 1;
  });
}

describe('native project command delivery', () => {
  afterEach(async function () {
    if (this.currentTest.state !== 'failed') return;
    await snapshots();
    const visible = await browser.execute(() => document.body.innerText.slice(-8000));
    await writeFile(join(evidence, phase + '-failed.txt'), visible);
  });
  it('keeps successful files, errors and uncertain side effects attached to their original replies', async () => {
    assert.ok(phase === 'run' || phase === 'reopen');
    await browser.setWindowSize(1760, 920);
    if (phase === 'run') {
      await ipc('create_project_workspace', { path: project, name: main });
      await ipc('create_project_workspace', { path: other, name: alternate });
      await ipc('set_agent_execution_permission', { permission: 'full_access' });
      await browser.refresh();
    }
    await choose(main);
    const projects = await ipc('get_workspaces');
    const sessionId = projects.find(workspace => workspace.name === main).activeSessionId;
    const messages = () => ipc('get_messages', { sessionId });
    if (phase === 'run') {
      for (const [mode, request] of Object.entries(requests)) {
        await sendMessage(browser, request);
        await browser.waitUntil(async () => {
          const rows = await messages();
          return rows.some(row => !row.isProvisional && row.taskRun &&
            (row.toolResults ?? []).some(r => r.callId === 'delivery-' + mode) &&
            !['running', 'awaiting_confirmation'].includes(row.taskRun.status));
        }, { timeout: 60_000, interval: 300, timeoutMsg: 'Missing terminal reply for ' + mode });
      }
    }
    const records = await messages();
    await writeFile(join(evidence, phase + '-commands.json'), JSON.stringify(
      records.filter(row => row.role === 'assistant').map(row => ({ id: row.id, text: row.content,
        status: row.taskRun?.status, results: (row.toolResults ?? []).map(({ callId, output }) => ({ callId, output })) })), null, 2));
    assert.deepEqual(userMessages(records), Object.values(requests));
    const receipts = readReceipts(records);
    for (const field of ['callId', 'messageId', 'taskId']) {
      assert.equal(new Set(Object.values(receipts).map(result => result[field])).size, 3, field);
    }
    const success = records.find(row => row.content.includes('[打开周报]') && row.role === 'assistant');
    assert.ok(success);
    await openReport(success.id, phase === 'run');
    if (phase === 'run') {
      await browser.waitUntil(reportColumnsAreVisible, { timeout: 5000,
        timeoutMsg: 'The conversation, report content and file index should be visible in that order' });
      const wasDark = await browser.execute(() => document.documentElement.classList.contains('dark'));
      for (const [dark, filename] of [[false, 'report.png'], [true, 'report-dark.png']]) {
        await browser.execute(useDark => document.documentElement.classList.toggle('dark', useDark), dark);
        await browser.saveScreenshot(join(evidence, filename));
      }
      await browser.execute(useDark => document.documentElement.classList.toggle('dark', useDark), wasDark);
      await browser.setWindowSize(460, 820);
      await browser.waitUntil(async () => await browser.$('button.right-panel-back').isDisplayed()
        && !await browser.$('.workbench-file-browser').isDisplayed(),
      { timeout: 8000, timeoutMsg: 'The narrow workbench should show a full-width preview and a way back' });
      assert.match(await browser.$('.file-preview').getText(), /合计 62/);
      await browser.saveScreenshot(join(evidence, 'report-narrow.png'));
      await browser.setWindowSize(1760, 920);
      await browser.waitUntil(reportColumnsAreVisible, { timeout: 8000,
        timeoutMsg: 'Expanding the window should bring back the conversation and file index' });
      assert.match(await browser.$('.file-preview').getText(), /合计 62/);
    }
    const returnToReply = async () => {
      await browser.$('button[aria-label="关闭工作侧栏"]').click();
      await browser.waitUntil(() => browser.execute((path) =>
        document.activeElement?.getAttribute('aria-label') === '在工作台中定位 ' + path, report),
      { timeout: 5000, timeoutMsg: 'Closing the workbench did not return focus to the delivered report' });
    };
    await returnToReply();
    if (phase === 'run') {
      await reveal(await (await rowFor(success.id)).$('[aria-label="本次交付文件"]'));
      await browser.saveScreenshot(join(evidence, 'conversation.png'));
    }
    await choose(alternate);
    assert.ok(!(await browser.$('.messages').getText()).includes('合计 62'));
    assert.equal(await browser.$('.file-preview').isDisplayed(), false);
    await choose(main);
    await openReport(success.id);
    if (phase === 'run') await openFilteredReport();
    await returnToReply();

    const failure = await rowFor(receipts.failure.messageId);
    await reveal(await failure.$('.desktop-action-receipt--failed p'));
    const diagnostic = await failure.getText();
    assert.ok(!diagnostic.includes('请检查模型连接'), diagnostic);
    assert.match(diagnostic, /退出码\s*7/);
    assert.ok(diagnostic.includes('缺少必填金额'), diagnostic);
    if (phase === 'run') await browser.saveScreenshot(join(evidence, 'failure.png'));
    const unknown = await rowFor(receipts.unknown.messageId);
    const review = await unknown.$('[aria-label="核对操作结果"]');
    await reveal(await review.$('p'));
    assert.ok((await unknown.getText()).includes('结果待核对'));
    assert.match(await review.getText(), /超时[（(]?5\s*秒/);
    const buttons = await unknown.$$('button');
    const controls = [];
    for (const button of buttons) controls.push(await button.getText());
    assert.ok(!controls.some(label => /^(继续|重试|重跑)/.test(label)), JSON.stringify(controls));
    const continuation = await browser.tauri.execute(async ({ core }, req) => {
      try { await core.invoke('continue_agent_task', { req }); return ''; }
      catch (error) { return String(error); }
    }, { sessionId, messageId: receipts.unknown.messageId });
    assert.match(continuation, /unknown result|结果.*核对/i);
    assert.deepEqual(userMessages(await messages()), Object.values(requests));
    if (phase === 'reopen') await browser.saveScreenshot(join(evidence, 'reopen.png'));
    const executions = (await readFile(join(project, 'executions.txt'), 'utf8')).trim().split(/\r?\n/);
    assert.deepEqual(executions, Object.keys(requests));
    await writeFile(join(evidence, phase + '.json'),
      JSON.stringify({ sessionId, receipts, result: report, executions, continuation, controls }, null, 2));
  }).timeout(240_000);
});
