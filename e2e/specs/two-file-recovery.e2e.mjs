import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

describe('native project file recovery', () => {
  it('keeps the first write and completes the remaining operations after reopening', async () => {
    const phase = process.env.ANGELBOT_DESKTOP_E2E_TWO_FILE_RECOVERY;
    const { evidence, project, projectName, request, continuation, final, files } = JSON.parse(
      process.env.ANGELBOT_DESKTOP_E2E_TWO_FILE_FIXTURE ?? '{}');
    assert.ok(['first', 'reopen'].includes(phase));
    assert.ok(isAbsolute(evidence) && isAbsolute(project));
    const [first, second] = Object.keys(files);
    const invoke = (command, args) => browser.tauri.execute(({ core }, call) => core.invoke(call.command, call.args), { command, args });
    if (phase === 'first') {
      const opened = await invoke('create_project_workspace', { path: project, name: projectName });
      assert.equal(opened.workspace.kind, 'project');
      await invoke('set_agent_execution_permission', { permission: 'ask' });
      await browser.refresh();
    }
    const workspaces = await invoke('get_workspaces');
    const workspace = workspaces.find(item => item.kind === 'project' && item.name === projectName);
    assert.ok(workspace?.activeSessionId);
    const hidden = await browser.execute(() => document.querySelector('.sidebar')?.getBoundingClientRect().right <= 0);
    if (hidden) await browser.$('[aria-label="打开菜单"]').click();
    const quickSwitch = await browser.$('[aria-label="快速切换"]');
    await quickSwitch.waitForDisplayed({ timeout: 20_000 });
    await quickSwitch.click();
    const commandSearch = await browser.$('#command-palette-input');
    await commandSearch.waitForDisplayed({ timeout: 5_000 });
    await commandSearch.setValue(projectName);
    await browser.keys(['Enter']);
    await browser.waitUntil(async () => (await browser.$('.session-item-select.active .session-item-title').getText()) === projectName, {
      timeout: 10_000, timeoutMsg: 'The isolated project did not become active',
    });

    const sessionId = workspace.activeSessionId;
    const messages = () => invoke('get_messages', { sessionId });
    const users = rows => rows.filter(row => row.role === 'user').map(row => row.content);
    const waitForReply = marker => browser.waitUntil(async () => (await messages()).some(row =>
      row.role === 'assistant' && row.content.includes(marker)), {
      timeout: 45_000, interval: 200, timeoutMsg: `The durable assistant response is missing ${marker}`,
    });
    const approveWrite = async name => {
      const approval = await browser.$('button=允许一次');
      await approval.waitForDisplayed({ timeout: 20_000 });
      assert.equal((await browser.$$('button=允许一次')).length, 1);
      assert.equal(existsSync(join(project, name)), false, 'The file write ran before consent');
      await approval.click();
    };
    const assertFirstFile = () => assert.equal(readFileSync(join(project, first), 'utf8'), `${files[first]}\n`);
    const openFileLink = async (surface, name) => {
      const citation = await surface.$(`[aria-label="在工作台中定位 ${name}"]`);
      await citation.waitForDisplayed({ timeout: 15_000 });
      await citation.click();
      const preview = await browser.$('.file-preview');
      await preview.waitForDisplayed({ timeout: 10_000 });
      await browser.waitUntil(async () => (await preview.getText()).includes(files[name]), {
        timeout: 10_000, timeoutMsg: `The file link did not open the expected contents for ${name}`,
      });
      return preview;
    };
    const failureNotice = '模型请求未能完成。任务状态已安全保留，请检查模型连接后继续。';
    const proof = { phase, sessionId, workspaceId: workspace.id };

    if (phase === 'first') {
      assert.deepEqual(await messages(), []);
      await sendMessage(browser, request);
      await approveWrite(first);
      await waitForReply(failureNotice);
      const rows = await messages();
      assert.deepEqual(users(rows), [request]);
      const failed = rows.findLast(row => row.role === 'assistant' && row.content.includes(failureNotice));
      assert.equal(failed.taskRun?.status, 'needs_attention');
      assertFirstFile();
      assert.equal(existsSync(join(project, second)), false);
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes(failureNotice), { timeout: 10_000 });
      const recovery = await browser.$('section[aria-label="任务恢复"]');
      await openFileLink(recovery, first);
      proof.openedFileAtFailure = first;
      proof.interruptedAfterFirstWrite = true;
    } else {
      const before = await messages();
      assert.deepEqual(users(before), [request]);
      assert.ok(before.some(row => row.role === 'assistant' && row.content.includes(failureNotice)));
      assertFirstFile();
      await sendMessage(browser, continuation);
      await approveWrite(second);
      await waitForReply(final);
      const after = await messages();
      assert.deepEqual(users(after), [request, continuation]);
      assert.equal(after.findLast(row => row.role === 'assistant').taskRun?.status, 'completed');
      await browser.$('.message-bubble--content-stream').waitForExist({ reverse: true, timeout: 15_000 });
      proof.openedFiles = [];
      for (const name of Object.keys(files)) {
        const preview = await openFileLink(browser, name);
        proof.openedFiles.push(name);
        if (name !== second) await preview.$('button=关闭').click();
      }
    }
    await browser.saveScreenshot(join(evidence, `${phase}.png`));
    writeFileSync(join(evidence, `${phase}.json`), JSON.stringify(proof, null, 2));
  }).timeout(120_000);
});
