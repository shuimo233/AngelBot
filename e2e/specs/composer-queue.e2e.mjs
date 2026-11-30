import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

describe('daily conversation queue', () => {
  it('recovers the unsent follow-up across a process restart', async () => {
    const first = '整理账单';
    const second = '导出 CSV';
    const queue = browser.$('section[aria-label="待发送队列"]');
    const items = () => browser.execute(() =>
      [...document.querySelectorAll('.composer-queue-text')].map(item => item.textContent.trim()));
    const messages = () => browser.tauri.execute(async ({ core }) => {
      const [workspace] = await core.invoke('get_workspaces');
      return core.invoke('get_messages', { sessionId: workspace.activeSessionId });
    });
    const stop = async () => {
      await browser.$('button[title="停止运行"]').click();
      await browser.$('textarea[placeholder="给 AngelBot 发消息…"]').waitForDisplayed();
    };
    const phase = process.env.ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY;
    const evidence = process.env.ANGELBOT_DESKTOP_E2E_RECOVERY_EVIDENCE_DIR;
    if (phase === 'first') {
      await sendMessage(browser, '等待后续指令');
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-model-waiting'));
      const mode = browser.$('select[aria-label="指令发送方式"]');
      await mode.selectByAttribute('value', 'queue');
      for (const text of [first, second]) {
        await browser.$('.composer-textarea').setValue(text);
        await browser.$('button[aria-label="加入队列"]').click();
        await browser.waitUntil(async () => (await items()).includes(text));
      }
      assert.deepEqual(await items(), [first, second]);
      await stop();
      await queue.$('button=发送下一条').click();
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-model-waiting'));
      await stop();
    } else {
      assert.equal(phase, 'reopen');
    }
    await browser.waitUntil(async () => (await items()).length === 1);
    assert.deepEqual(await items(), [second]);
    const sent = (await messages()).filter(message => message.role === 'user').map(message => message.content);
    assert.deepEqual(sent, ['等待后续指令', first]);
    await browser.saveScreenshot(join(evidence, `queue-${phase}.png`));
    if (phase === 'reopen') {
      await queue.$('button[aria-label="编辑第 1 条待发消息"]').click();
      const edited = '导出本月 CSV\n保留原始日期';
      await queue.$('[aria-label="待发消息内容"]').setValue(edited);
      await queue.$('button=保存').click();
      await browser.waitUntil(async () => (await items())[0] === edited);
      await queue.$('button[aria-label="移除第 1 条待发消息"]').click();
      await queue.waitForExist({ reverse: true });
      const remaining = await browser.tauri.execute(async ({ core }) => {
        const [workspace] = await core.invoke('get_workspaces');
        return core.invoke('composer_queue', { sessionId: workspace.activeSessionId, action: { kind: 'read' } });
      });
      assert.deepEqual(remaining, []);
      assert.equal((await messages()).filter(message => message.role === 'user').length, 2);
    }
  });
});
