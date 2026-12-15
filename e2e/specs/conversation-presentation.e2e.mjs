import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sendMessage } from './conversation-fixture.mjs';

describe('native conversation presentation contracts', () => {
  it('separately verifies personality, composer layout and typography', async () => {
    const phase = process.env.ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY;
    const evidence = process.env.ANGELBOT_DESKTOP_E2E_RECOVERY_EVIDENCE_DIR;

    if (phase === 'first') {
      const openPersonality = () => browser.execute(() => {
        window.dispatchEvent(new CustomEvent('open-settings', { detail: 'personality' }));
      });
      const settingsDialog = () => browser.$('[role="dialog"][aria-modal="true"]');
      const selectTab = async (dialog, label) => {
        const tab = await dialog.$(`button=${label}`);
        await tab.click();
        assert.equal(await tab.getAttribute('aria-selected'), 'true');
      };
      const cardField = async (dialog, name) => {
        const label = await dialog.$(`label=${name}`);
        return dialog.$(`[id="${await label.getAttribute('for')}"]`);
      };
      await openPersonality();
      const settings = await settingsDialog();
      await settings.$('.personality-current-card').waitForDisplayed({ timeout: 5_000 });
      const tabs = await settings.$$('.personality-tabs [role="tab"]');
      assert.deepEqual(await tabs.map(tab => tab.getText()), ['基础人格', '人物卡']);
      assert.equal(await tabs[0].getAttribute('aria-selected'), 'true');
      assert.equal(await settings.$('.settings-save-btn').isEnabled(), false);
      const originalProfile = await browser.execute(() => localStorage.getItem('angelbot_profile'));
      const expected = {
        角色底色: '说话从容，愿意听我把事情说明白。',
        相处习惯: '先听我说完，再一起梳理。',
        对话示例: '我说「今天有点累」，你说「那我们从最想说的那件事开始」。',
      };
      await (await cardField(settings, '角色底色')).setValue(expected.角色底色);
      assert.equal(await settings.$('.settings-save-btn').isEnabled(), true);
      await selectTab(settings, '人物卡');
      const fileActions = settings.$('[role="group"][aria-label="人物卡文件"]');
      await fileActions.$('button=导入人物卡').waitForDisplayed();
      const chooseExternalCard = () => browser.execute(() => {
        const input = document.querySelector('.personality-settings input[type="file"]');
        const files = new DataTransfer();
        const card = { name: '林溪', description: '先听对方把话说完。', first_mes: '今天想聊点什么？', scenario: '周日傍晚，街角的书店快关门了。' };
        files.items.add(new File([JSON.stringify(card)], 'linxi.json', { type: 'application/json' }));
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await chooseExternalCard();
      const preview = await browser.$('[aria-label="导入预览"]');
      await preview.waitForDisplayed();
      assert.equal(await preview.$('h4=林溪').getText(), '林溪');
      const previewText = await preview.getText();
      assert.ok(previewText.includes('先听对方把话说完。'));
      assert.ok(!previewText.includes('周日傍晚，街角的书店快关门了。'));
      await browser.saveScreenshot(join(evidence, 'personality-preview.png'));
      await browser.$('.ui-dialog').$('button=取消').click();
      await preview.waitForDisplayed({ reverse: true });
      await selectTab(settings, '基础人格');
      assert.equal(await (await cardField(settings, '角色底色')).getValue(), expected.角色底色);
      await settings.$('.persona-learning-row').click();
      // The accessible checkbox overlays the visible switch track at opacity zero.
      const memory = await settings.$('[aria-label="记忆开关"]');
      await memory.$('input[type="checkbox"] + .ui-switch-track').waitForDisplayed({ timeout: 5_000 });
      assert.ok(await memory.$('input[type="checkbox"]').isEnabled());
      await settings.$('button=对话').click();
      await settings.$('button=编辑设定').click();
      await settings.$('.personality-current-card').waitForDisplayed({ timeout: 5_000 });
      await selectTab(settings, '人物卡');
      await settings.$('aria/试写人物卡').waitForDisplayed({ timeout: 5_000 });
      for (const name of ['相处习惯', '对话示例']) await (await cardField(settings, name)).setValue(expected[name]);
      await selectTab(settings, '基础人格');
      assert.equal(await (await cardField(settings, '角色底色')).getValue(), expected.角色底色);
      assert.equal(await browser.execute(() => localStorage.getItem('angelbot_profile')), originalProfile);
      await settings.$('.settings-save-btn').click();
      await settings.$('button=已保存').waitForDisplayed({ timeout: 5_000 });
      await browser.saveScreenshot(join(evidence, 'personality-settings.png'));
      await settings.$('button[aria-label="关闭"]').click();
      await settings.waitForDisplayed({ reverse: true, timeout: 5_000 });
      await openPersonality();
      const reopened = await settingsDialog();
      await reopened.waitForDisplayed({ timeout: 5_000 });
      await reopened.$('.personality-current-card').waitForDisplayed({ timeout: 5_000 });
      assert.equal(await (await cardField(reopened, '角色底色')).getValue(), expected.角色底色);
      await selectTab(reopened, '人物卡');
      for (const name of ['相处习惯', '对话示例']) assert.equal(await (await cardField(reopened, name)).getValue(), expected[name]);
      await browser.saveScreenshot(join(evidence, 'personality-writing.png'));
      await chooseExternalCard();
      const importDialog = browser.$('.ui-dialog');
      await importDialog.$('button=应用到草稿').waitForDisplayed();
      await importDialog.$('button=应用到草稿').click();
      await reopened.$('.settings-save-btn').click();
      await reopened.$('button=已保存').waitForDisplayed();
      const savedCard = await browser.execute(() => JSON.parse(localStorage.getItem('angelbot_profile')).characterCard);
      assert.equal(savedCard.rawData.name, '林溪');
      assert.equal(Object.hasOwn(savedCard, 'scenario'), false);
      assert.equal(Object.hasOwn(savedCard.rawData, 'scenario'), false);
      await reopened.$('button[aria-label="关闭"]').click();

      await sendMessage(browser, 'native-ui-idle：只用于验收排版，不执行操作。');
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-ui-idle-ok'), { timeout: 20_000 });
      const composerLayout = () => browser.execute(() => {
        const bar = document.querySelector('.composer-bar').getBoundingClientRect();
        const input = document.querySelector('.composer-textarea').getBoundingClientRect();
        const toolbar = document.querySelector('.composer-toolbar-row').getBoundingClientRect();
        const actions = document.querySelector('.composer-bar-right').getBoundingClientRect();
        const popup = document.querySelector('.environment-panel')?.getBoundingClientRect();
        const modelNotice = document.querySelector('.model-config-notice')?.getBoundingClientRect();
        const modelButton = document.querySelector('.model-config-notice__actions .is-primary')?.getBoundingClientRect();
        const footer = [...document.querySelectorAll('.message-row.user .message-footer')].at(-1);
        const time = footer.querySelector('.message-time').getBoundingClientRect();
        const bubble = footer.closest('.message-row').querySelector('.message-bubble').getBoundingClientRect();
        const edit = footer.querySelector('.action-btn').getBoundingClientRect();
        return {
          viewport: innerWidth,
          height: innerHeight,
          oneSurface: bar.top <= input.top && input.bottom <= toolbar.top && toolbar.bottom <= bar.bottom,
          fullWidthInput: bar.width - input.width <= 28,
          actionsFit: actions.right <= bar.right && bar.bottom <= innerHeight,
          timeAtBubbleEdge: Math.abs(time.right - bubble.right) <= 1 && edit.right <= time.left,
          metadataOnOneLine: Math.abs((time.top + time.bottom) - (edit.top + edit.bottom)) <= 2,
          configurationFits: !popup || (popup.left >= bar.left && popup.right <= bar.right),
          modelNoticeFits: !modelButton || modelButton.bottom <= modelNotice.bottom,
        };
      });
      const assertComposerLayout = ({ viewport, height, ...checks }) => {
        assert.ok(Object.values(checks).every(Boolean), JSON.stringify({ viewport, height, ...checks }));
      };
      const normalSize = await browser.getWindowSize();
      const idle = await composerLayout();
      assertComposerLayout(idle);
      await browser.saveScreenshot(join(evidence, 'conversation-composer-idle.png'));
      await browser.setWindowSize(430, 560);
      await browser.waitUntil(async () => (await composerLayout()).viewport <= 430, { timeout: 5_000 });
      const wasDark = await browser.execute(() => {
        const root = document.documentElement;
        const dark = root.classList.contains('dark');
        root.classList.add('dark');
        return dark;
      });
      const configuration = await browser.$('.environment-disclosure-trigger');
      await configuration.click();
      await browser.$('.environment-panel').waitForDisplayed();
      const compactIdle = await composerLayout();
      assertComposerLayout(compactIdle);
      await configuration.click();
      await browser.execute(() => {
        const transcript = document.querySelector('.messages');
        transcript.scrollTop = transcript.scrollHeight;
      });
      const draft = await browser.$('.composer-textarea');
      const blankHeight = (await draft.getSize()).height;
      await draft.setValue('请把前面的结果整理成一份简短清单，分开写已完成事项、需要确认的细节和下一步安排，最后标出最重要的一项。');
      await browser.waitUntil(async () => (await draft.getSize()).height > blankHeight, { timeout: 5_000 });
      assertComposerLayout(await composerLayout());
      await browser.saveScreenshot(join(evidence, 'conversation-composer-compact.png'));
      await browser.execute((dark) => document.documentElement.classList.toggle('dark', dark), wasDark);
      await browser.setWindowSize(normalSize.width, normalSize.height);
      await browser.waitUntil(async () => (await composerLayout()).viewport === idle.viewport, { timeout: 5_000 });

      await sendMessage(browser, 'native-ui-running：保持等待，用于检查运行中的布局。');
      await browser.waitUntil(async () => (await browser.$('.messages').getText()).includes('native-model-waiting'), {
        timeout: 20_000, interval: 100, timeoutMsg: 'Owned model did not enter its pending streaming future',
      });
      const conversationLayout = () => browser.execute(() => {
        const transcript = document.querySelector('.messages');
        const identity = document.querySelector('.chat-header-identity').getBoundingClientRect();
        const title = document.querySelector('.chat-header-session-title').getBoundingClientRect();
        return {
          viewport: innerWidth,
          transcriptStart: transcript.getBoundingClientRect().left + parseFloat(getComputedStyle(transcript).paddingLeft),
          composerStart: document.querySelector('.composer-input-root').getBoundingClientRect().left,
          headerStart: identity.left,
          titleFits: title.width > 0 && title.left >= identity.left && title.right <= identity.right + 1,
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      const assertConversationLayout = layout => {
        assert.ok(Math.abs(layout.transcriptStart - layout.composerStart) <= 1, JSON.stringify(layout));
        assert.ok(layout.titleFits && layout.pageWidth <= layout.viewport + 1, JSON.stringify(layout));
        // The header's identity group includes the assistant avatar in personal chat.
        if (layout.viewport > 959) assert.ok(Math.abs(layout.transcriptStart - layout.headerStart) <= 1, JSON.stringify(layout));
      };
      const wideLayout = await conversationLayout();
      assertConversationLayout(wideLayout);
      const running = await composerLayout();
      assertComposerLayout(running);
      await browser.saveScreenshot(join(evidence, 'active-run.png'));
      await browser.setWindowSize(820, 650);
      await browser.waitUntil(async () => (await conversationLayout()).viewport < wideLayout.viewport, { timeout: 5_000 });
      const compactLayout = await conversationLayout();
      assertConversationLayout(compactLayout);
      const compactRunning = await composerLayout();
      assertComposerLayout(compactRunning);
      await browser.saveScreenshot(join(evidence, 'active-run-compact.png'));
      await browser.setWindowSize(normalSize.width, normalSize.height);
      await browser.$('button[aria-label="停止运行"]').click();
      await browser.$('textarea[placeholder="给 AngelBot 发消息…"]').waitForEnabled({ timeout: 10_000 });
    }
    const typography = () => browser.execute(() => {
      const read = (selector) => {
        const style = getComputedStyle(document.querySelector(selector));
        return { size: style.fontSize, family: style.fontFamily };
      };
      return { input: read('.composer-textarea'), reply: read('.message-row.assistant .message-bubble'), navigation: read('.sidebar') };
    });
    if (phase === 'first') {
      const defaults = await typography();
      assert.equal(defaults.input.size, '15px');
      assert.equal(defaults.reply.size, '15px');
      await browser.execute(() => window.dispatchEvent(new CustomEvent('open-settings', { detail: 'appearance' })));
      const settingsDialog = await browser.$('[role="dialog"][aria-modal="true"]');
      const fontField = await settingsDialog.$('input[list]');
      await fontField.waitForDisplayed({ timeout: 5_000 });
      await fontField.setValue('KaiTi');
      await browser.execute(() => {
        const slider = document.querySelector('#chat-font-size');
        slider.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '18');
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const preview = await browser.execute(() => {
        const style = getComputedStyle(document.querySelector('.appearance-reading-preview'));
        return { size: style.fontSize, family: style.fontFamily };
      });
      assert.equal(preview.size, '18px');
      assert.match(preview.family, /KaiTi/);
      await browser.saveScreenshot(join(evidence, 'chat-typography-settings.png'));
      await settingsDialog.$('button[aria-label="关闭"]').click();
      assert.deepEqual((await typography()).navigation, defaults.navigation);
    }
    const styled = await typography();
    for (const style of [styled.input, styled.reply]) {
      assert.equal(style.size, '18px');
      assert.match(style.family, /KaiTi/);
    }
    await browser.saveScreenshot(join(evidence, `ui-${phase}.png`));
  });
});
