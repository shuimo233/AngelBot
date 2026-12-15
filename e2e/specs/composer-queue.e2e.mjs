import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

describe('daily conversation queue', () => {
  it('recovers the unsent follow-up across a process restart', async () => {
    const first = '整理账单';
    const second = '导出 CSV';
    const queue = browser.$('section[aria-label="待发送队列"]');
    const manage = queue.$('button[aria-haspopup="dialog"]');
    const panel = browser.$('.composer-queue-dialog');
    const items = () => browser.execute(() =>
      [...document.querySelectorAll('.composer-queue-text')].map(item => item.textContent.trim()));
    const messages = () => browser.tauri.execute(async ({ core }) => {
      const [workspace] = await core.invoke('get_workspaces');
      return core.invoke('get_messages', { sessionId: workspace.activeSessionId });
    });
    const stop = async () => {
      await browser.$('button[aria-label="停止运行"]').click();
      await browser.$('textarea[placeholder="给 AngelBot 发消息…"]').waitForDisplayed();
    };
    const phase = process.env.ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY;
    const evidence = process.env.ANGELBOT_DESKTOP_E2E_RECOVERY_EVIDENCE_DIR;
    if (phase === 'first') {
      await browser.$('.model-config-notice').waitForDisplayed();
      await sendMessage(browser, '等待后续指令');
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-model-waiting'));
      await browser.$('.model-config-notice').waitForExist({ reverse: true });
      const composer = browser.$('.composer-textarea');
      const stopButton = browser.$('button[aria-label="停止运行"]');
      assert.ok(await stopButton.isDisplayed());
      const runningBar = browser.$('[aria-label="运行控制"]');
      assert.doesNotMatch(await runningBar.getText(), /正在生成回复/);
      assert.ok(await runningBar.$('button[aria-label="暂停"]').isDisplayed());
      assert.equal((await browser.$$('.composer-run-action')).length, 0, 'empty running draft has no send actions');
      for (const [index, text] of [first, second].entries()) {
        await composer.setValue(text);
        if (index === 0) await browser.keys('Enter');
        else await runningBar.$('aria/排队').click();
        await browser.waitUntil(async () => (await manage.getText()).includes(`待发 ${index + 1} 条`));
        await browser.waitUntil(() => composer.isFocused()).catch(async cause => {
          const active = await browser.execute(() => [document.activeElement.tagName, document.activeElement.className]);
          throw new Error(`Queue item ${index + 1}: expected focus on composer, got ${JSON.stringify(active)}`, { cause });
        });
      }
      const originalSize = await browser.getWindowSize();
      await browser.setWindowSize(430, 560);
      await browser.waitUntil(() => browser.execute(() => innerWidth <= 430), { timeout: 5_000 })
        .catch(async error => { throw new Error(`${error.message}, window=${JSON.stringify(await browser.getWindowSize())}, viewport=${await browser.execute(() => [innerWidth, innerHeight])}`); });
      assert.equal((await browser.$$('.composer-run-action')).length, 0);
      await composer.setValue('顺便按日期排序');
      assert.ok(await runningBar.$('aria/引导').isDisplayed());
      const layout = await browser.execute(() => {
        const rect = element => element.getBoundingClientRect().toJSON();
        return { width: innerWidth, height: innerHeight, root: rect(document.querySelector('.composer-input-root')),
          queue: rect(document.querySelector('.composer-queue-summary')), input: rect(document.querySelector('.composer-textarea')),
          pause: rect(document.querySelector('.composer-bar button[aria-label="暂停"]')),
          controls: [...document.querySelectorAll('.composer-run-action, button[aria-label="停止运行"], .composer-queue-summary')].map(rect) };
      });
      await browser.saveScreenshot(join(evidence, 'queue-compact.png'));
      await writeFile(join(evidence, 'queue-compact-layout.json'), JSON.stringify(layout, null, 2));
      assert.ok(layout.controls.length === 4 && layout.queue.bottom <= layout.input.top + 1 &&
        layout.pause.top >= layout.input.bottom - 1 && layout.pause.bottom <= layout.height &&
        layout.controls.every(control => control.width > 0 &&
        control.left >= Math.max(0, layout.root.left) - 1 && control.right <= Math.min(layout.width, layout.root.right) + 1 &&
        control.top >= 0 && control.bottom <= layout.height), JSON.stringify(layout));
      await composer.clearValue();
      await manage.click();
      assert.deepEqual(await items(), [first, second]);
      await browser.keys('Escape');
      await panel.waitForExist({ reverse: true });
      assert.ok(await manage.isFocused(), 'Escape returns focus to the queue summary');
      await browser.setWindowSize(originalSize.width, originalSize.height);
      await stop();
      await browser.$('.model-config-notice').waitForDisplayed();
      await queue.$('button=发送下一条').click();
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-model-waiting'));
      await stop();
    } else {
      assert.equal(phase, 'reopen');
    }
    await browser.waitUntil(async () => (await manage.getText()).includes(second));
    await manage.click();
    assert.deepEqual(await items(), [second]);
    const sent = (await messages()).filter(message => message.role === 'user').map(message => message.content);
    assert.deepEqual(sent, ['等待后续指令', first]);
    await browser.saveScreenshot(join(evidence, `queue-${phase}.png`));
    if (phase === 'reopen') {
      await panel.$('button[aria-label="编辑第 1 条待发消息"]').click();
      const edited = '导出本月 CSV\n保留原始日期';
      await panel.$('[aria-label="待发消息内容"]').setValue(edited);
      await panel.$('button=保存').click();
      await browser.waitUntil(async () => (await items())[0] === edited);
      await panel.$('button[aria-label="移除第 1 条待发消息"]').click();
      await queue.waitForExist({ reverse: true });
      await panel.$('button=关闭').click();
      const remaining = await browser.tauri.execute(async ({ core }) => {
        const [workspace] = await core.invoke('get_workspaces');
        return core.invoke('composer_queue', { sessionId: workspace.activeSessionId, action: { kind: 'read' } });
      });
      assert.deepEqual(remaining, []);
      assert.equal((await messages()).filter(message => message.role === 'user').length, 2);
    } else {
      await panel.$('button=关闭').click();
    }
    await browser.$('button[aria-label="设置"]').click();
    await browser.$('button=对话').click();
    const enterChoices = browser.$('[role="radiogroup"][aria-label="运行中按 Enter"]');
    const steerDefault = enterChoices.$('input[value="steer"]');
    await steerDefault.waitForExist();
    if (phase === 'first') {
      assert.ok(await enterChoices.$('input[value="queue"]').isSelected());
      await enterChoices.$('label*=引导').click();
    }
    assert.ok(await steerDefault.isSelected(), 'The selected Enter action survives reopening the desktop app');
    await browser.$('.settings-close-btn').click();
  });
});
