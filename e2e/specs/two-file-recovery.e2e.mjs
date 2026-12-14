import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

describe('native project file recovery', () => {
  it('keeps the first write and completes the remaining operations after reopening', async () => {
    const phase = process.env.ANGELBOT_DESKTOP_E2E_TWO_FILE_RECOVERY;
    const { evidence, project, projectName, request, continuation, final, partial, files, handEdit, stopRequest } = JSON.parse(
      process.env.ANGELBOT_DESKTOP_E2E_TWO_FILE_FIXTURE ?? '{}');
    assert.ok(['first', 'reopen', 'offline', 'resumed', 'stopped'].includes(phase));
    assert.ok(isAbsolute(evidence) && isAbsolute(project));
    const [first, second] = Object.keys(files);
    const invoke = (command, args) => browser.tauri.execute(({ core }, call) => core.invoke(call.command, call.args), { command, args });
    if (phase === 'first' || phase === 'offline') {
      const opened = await invoke('create_project_workspace', { path: project, name: projectName });
      assert.equal(opened.workspace.kind, 'project');
      await invoke('set_agent_execution_permission', { permission: phase === 'offline' ? 'workspace_auto' : 'ask' });
      await browser.refresh();
    }
    const workspaces = await invoke('get_workspaces');
    const workspace = workspaces.find(item => item.kind === 'project' && item.name === projectName);
    assert.ok(workspace?.activeSessionId);
    const revealSidebar = async () => {
      const sidebar = await browser.$('.sidebar');
      await sidebar.waitForExist({ timeout: 10_000 });
      if (!await sidebar.isDisplayed()) await browser.$('[aria-label="打开菜单"]').click();
      await browser.waitUntil(() => browser.execute(() => document.querySelector('.sidebar')?.getBoundingClientRect().left >= 0),
        { timeout: 5_000, timeoutMsg: 'Sidebar did not finish opening' });
    };
    if (phase !== 'resumed') {
      await revealSidebar();
      const quickSwitch = await browser.$('[aria-label="快速切换"]');
      await quickSwitch.waitForDisplayed({ timeout: 20_000 });
      await quickSwitch.click();
      const commandSearch = await browser.$('#command-palette-input');
      await commandSearch.waitForDisplayed({ timeout: 5_000 });
      await commandSearch.setValue(projectName);
      await browser.keys(['Enter']);
    }
    // Compact windows hide the project shortcuts after returning to chat.
    await browser.waitUntil(() => browser.execute(name =>
      document.querySelector('.session-item-select.active .session-item-title')?.textContent === name
      && document.querySelector('.chat-header-session-title')?.textContent === name, projectName), {
      timeout: 10_000, timeoutMsg: 'The isolated project did not become active',
    });

    const sessionId = workspace.activeSessionId;
    const messages = () => invoke('get_messages', { sessionId });
    const users = rows => rows.filter(row => row.role === 'user').map(row => row.content);
    const waitForReply = marker => browser.waitUntil(async () => (await messages()).some(row =>
      row.role === 'assistant' && row.content.includes(marker)), {
      timeout: 45_000, interval: 200, timeoutMsg: `The durable assistant response is missing ${marker}`,
    });
    const waitForReconnect = () => browser.waitUntil(async () => browser.execute(() =>
      document.querySelector('.agent-run-controls .agent-run-status[role="status"]')?.innerText.includes('自动重连')), {
      timeout: 12_000, interval: 100, timeoutMsg: 'The interrupted stream did not enter automatic recovery',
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

    if (phase === 'offline') {
      assert.deepEqual(await messages(), []);
      await sendMessage(browser, request);
      await waitForReconnect();
      assertFirstFile();
      assert.equal(existsSync(join(project, second)), false);
      assert.ok(!(await browser.$('.messages').getText()).includes(partial));
      // End the driver session while reconnecting, with no Stop or Continue command.
    } else if (phase === 'resumed' || phase === 'stopped') {
      // The unique interrupted project has to open and finish without any input.
      await waitForReply(final);
      const rows = await messages();
      assert.deepEqual(users(rows), phase === 'resumed' ? [request] : [request, stopRequest]);
      assert.ok(rows.every(row => !row.content.includes(partial)));
      const replies = rows.filter(row => row.role === 'assistant' && row.content.includes(final));
      assert.equal(replies.length, 1);
      assert.equal(replies[0].taskRun?.status, 'completed');
      proof.replyId = replies[0].id;
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes(final), {
        timeout: 10_000, timeoutMsg: 'Resumed answer not visible in the project',
      });
      assert.equal(readFileSync(join(project, first), 'utf8'), `${files[first]}\n${handEdit}\n`);
      assert.equal(readFileSync(join(project, second), 'utf8'), `${files[second]}\n`);
      if (phase === 'resumed') {
        await browser.saveScreenshot(join(evidence, 'resumed.png'));
        await sendMessage(browser, stopRequest);
        await waitForReconnect();
        await browser.$('button[aria-label="停止运行"]').click();
        await browser.waitUntil(async () => (await messages()).at(-1)?.taskRun?.status === 'stopped', {
          timeout: 5_000, timeoutMsg: 'Stop did not cancel reconnection',
        });
      }
      const stopped = (await messages()).at(-1);
      assert.equal(stopped.taskRun?.status, 'stopped');
      assert.equal(stopped.taskRun.resumable, false);
      proof.stopId = stopped.id;
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('任务已停止'), {
        timeout: 5_000, timeoutMsg: 'Stopped status not visible',
      });
    } else if (phase === 'first') {
      assert.deepEqual(await messages(), []);
      await sendMessage(browser, request);
      await browser.$('button=允许一次').waitForDisplayed({ timeout: 20_000 });
      let pending;
      await browser.waitUntil(async () => {
        pending = (await messages()).at(-1);
        return pending?.taskRun?.status === 'awaiting_confirmation';
      }, { timeout: 10_000, timeoutMsg: 'The first file approval was not persisted' });
      const call = pending.toolCalls.find(tool => tool.name === 'write_file');
      assert.ok(call?.id);
      const approvals = async () => (await invoke('get_unread_chat_replies'))
        .filter(target => target.workspaceId === workspace.id && target.kind === 'approval');
      const personal = workspaces.find(item => item.kind === 'personal');
      assert.ok(personal?.activeSessionId);
      const dailyMessages = () => invoke('get_messages', { sessionId: personal.activeSessionId });
      const before = await dailyMessages();
      await revealSidebar();
      await browser.$('.sidebar-primary-nav-item[aria-label="日常"]').click();
      await browser.waitUntil(() => browser.execute(() =>
        document.querySelector('.chat-header-session-title')?.textContent === 'AngelBot 日常'
        && !document.querySelector('[data-approval-call]')), { timeout: 10_000 });
      await revealSidebar();
      const projects = await browser.$('.sidebar-primary-nav-item[aria-label="项目"][data-pending-approval]');
      await projects.waitForDisplayed({ timeout: 10_000 });
      assert.match(await projects.getText(), /待确认/);
      const targets = await approvals();
      assert.equal(targets.length, 1);
      assert.equal(targets[0].sessionId, sessionId);
      assert.equal(targets[0].messageId, pending.id);
      assert.equal(existsSync(join(project, first)), false);
      assert.deepEqual(await dailyMessages(), before);
      await browser.saveScreenshot(join(evidence, 'approval-away.png'));

      await projects.click();
      const entry = await browser.$('.project-entry[data-pending-approval]');
      await entry.waitForDisplayed({ timeout: 10_000 });
      assert.equal(await entry.$('strong').getText(), projectName);
      assert.match(await entry.getText(), /待确认/);
      await entry.click();
      const original = await browser.$(`[data-conversation-message-id="${pending.id}"] [data-approval-call="${call.id}"]`);
      await original.waitForDisplayed({ timeout: 10_000 });
      await original.$('button=允许一次').waitForDisplayed({ timeout: 10_000 });
      assert.deepEqual(await approvals(), targets, 'Opening a project must not approve a write or clear the request');
      await browser.saveScreenshot(join(evidence, 'approval-return.png'));
      await approveWrite(first);
      await waitForReply(failureNotice);
      const remaining = await approvals();
      assert.deepEqual(remaining, []);
      proof.approval = { target: targets[0], callId: call.id, dailyMessages: before.length, remaining: remaining.length };
      const rows = await messages();
      assert.deepEqual(users(rows), [request]);
      const failed = rows.findLast(row => row.role === 'assistant' && row.content.includes(failureNotice));
      assert.equal(failed.taskRun?.status, 'needs_attention');
      assertFirstFile();
      assert.equal(existsSync(join(project, second)), false);
      const recovery = await browser.$('section[aria-label="任务恢复"]');
      await recovery.$('button=检查模型连接').waitForDisplayed({ timeout: 10_000 });
      assert.match(await recovery.getText(), /模型请求未完成/);
      assert.ok(!(await browser.$('.messages').getText()).includes(failureNotice), 'Recovery must not echo the failure as a second reply');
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
      await waitForReconnect();
      const writtenAt = statSync(join(project, second), { bigint: true }).mtimeNs;
      assert.equal(readFileSync(join(project, second), 'utf8'), `${files[second]}\n`);
      assert.ok(!(await browser.$('.messages').getText()).includes(partial));
      await browser.saveScreenshot(join(evidence, 'retry.png'));
      // No interaction while the provider drops a response and then loses transport.
      await waitForReply(final);
      const after = await messages();
      assert.deepEqual(users(after), [request, continuation]);
      const reply = after.findLast(row => row.role === 'assistant');
      assert.equal(reply.taskRun?.status, 'completed');
      assert.ok(reply.content.includes(final));
      assert.ok(after.every(row => !row.content.includes(partial)));
      assert.equal(statSync(join(project, second), { bigint: true }).mtimeNs, writtenAt);
      proof.replyId = reply.id;
      await browser.$('.message-bubble--content-stream').waitForExist({ reverse: true, timeout: 15_000 });
      assert.ok(!(await browser.$('.messages').getText()).includes(partial));
      assert.ok(!(await browser.$$('button=允许一次')).length);
      proof.openedFiles = [];
      for (const name of Object.keys(files)) {
        const preview = await openFileLink(browser, name);
        proof.openedFiles.push(name);
        if (name !== second) {
          const back = await browser.$('button.right-panel-back');
          if (await back.isDisplayed()) await back.click();
          else await preview.$('button[aria-label="关闭文件预览"]').click();
          await preview.waitForExist({ reverse: true, timeout: 5_000 });
        }
      }
    }
    if (phase !== 'resumed') await browser.saveScreenshot(join(evidence, `${phase}.png`));
    writeFileSync(join(evidence, `${phase}.json`), JSON.stringify(proof, null, 2));
  }).timeout(120_000);
});
