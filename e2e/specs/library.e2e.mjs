import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Key } from 'webdriverio';

const evidence = join(process.cwd(), 'logs', 'runs', 'library', process.env.ANGELBOT_WDIO_RUN_ID);
const slot = name => browser.$(`[role="tab"][aria-label="${name}"]`);
const dialog = () => browser.$('[role="dialog"]');
const ipc = (name, args = {}) => browser.tauri.execute(({ core }, name, args) => core.invoke(name, args), name, args);
const waitText = (selector, needle) => browser.waitUntil(async () => {
  const element = await browser.$(selector);
  return await element.isExisting() && (await element.getText()).includes(needle);
}, { timeout: 10_000, timeoutMsg: `Could not find "${needle}" in ${selector}` });
async function libraryNavigation() {
  // Windows display scaling can leave the refreshed window in compact layout.
  const menu = await browser.$('[aria-label="打开菜单"]');
  const nav = await browser.$('.sidebar-primary-nav button[aria-label="资料库"]');
  await browser.waitUntil(async () => await menu.isDisplayed() || await nav.isDisplayed(), { timeout: 12_000 });
  if (await menu.isDisplayed()) await menu.click();
  await nav.waitForDisplayed({ timeout: 12_000 });
  return nav;
}

async function openSlot(name) {
  await (await slot(name)).click();
  assert.equal(await (await slot(name)).getAttribute('aria-selected'), 'true');
}
async function openMemory(kind) {
  await openSlot('记忆');
  const choice = await browser.$('[data-memo="' + kind + '"]');
  await choice.click();
  assert.equal(await choice.getAttribute('aria-pressed'), 'true');
}

async function chooseScope(parent, id) {
  await parent.$('[aria-label^="更改适用范围"]').click();
  await parent.$('[data-scope-option="' + id + '"]').click();
}

async function submitMemory(text) {
  const form = await dialog();
  await form.$('textarea').setValue(text);
  await form.$('button=保存').click();
  return memoryRow(text);
}

async function memoryRow(text) {
  let found;
  await browser.waitUntil(async () => {
    for (const row of await browser.$$('.library-memory li')) {
      if ((await row.getText()).includes(text)) { found = row; return true; }
    }
    return false;
  }, { timeout: 10_000, timeoutMsg: `Missing memory row: ${text}` });
  return found;
}

async function setTheme(dark) {
  const isDark = () => browser.execute(() => document.documentElement.classList.contains('dark'));
  if (await isDark() === dark) return;
  await browser.$(`button[aria-label="${dark ? '深色模式' : '浅色模式'}"]`).click();
  await browser.waitUntil(async () => await isDark() === dark);
}

async function screenshot(file) {
  await browser.saveScreenshot(join(evidence, file));
}

describe('native Morning library pilot', () => {
  afterEach(async function () {
    if (this.currentTest?.state !== 'failed') return;
    await browser.saveScreenshot(join(evidence, 'failed.png'));
    const visible = await browser.execute(() => document.body.innerText.slice(-3500));
    await writeFile(join(evidence, 'last-screen.txt'), visible);
  });
  it('changes all six categories and keeps the complete rule readable in a narrow window', async () => {
    await mkdir(evidence, { recursive: true });
    console.log('Library desktop evidence:', evidence);
    await browser.setWindowSize(1650, 1000);
    const [daily] = await ipc('get_workspaces');
    assert.equal(daily.kind, 'personal');
    const nav = await libraryNavigation();
    await setTheme(false);
    await nav.click();
    await openMemory('constraints');
    await waitText('.library-memory [role="status"]', '正在读取');
    await browser.pause(1200); // Let the native resize indicator clear while the first read is pending.
    await waitText('.library-memory [role="status"]', '正在读取');
    await screenshot('loading.png');
    await waitText('.library-memory [role="status"]', '还没有约定');
    await screenshot('empty.png');
    await browser.$('.sidebar-primary-nav button[aria-label="日常"]').click();
    // Only the fixture process and the isolated workspace are connected.
    const serverId = 'library-local-notes';
    await ipc('save_mcp_server', { server: {
      id: serverId, name: '项目笔记', command: process.execPath,
      args: '"' + fileURLToPath(new URL('../fixtures/mcp-stdio.cjs', import.meta.url)) + '"',
      enabled: true, env: '', enabledWorkspaceIds: [daily.id],
    } });
    const initialRules = [
      '讨论设计方案时，先对齐用户正在解决的问题。',
      '核对交付清单时，把需要用户确认的事项放在最后。',
      '给访谈记录命名时保留日期和主题。',
      '整理文件前，先核对是否还有进行中的任务。',
      ...Array.from({ length: 8 }, (_, index) => `整理第 ${index + 1} 组调研材料时，在标题中保留来源日期与议题。`),
    ];
    for (const content of initialRules) await ipc('save_library_rule', { input: { content } });
    const initialCount = initialRules.length;
    const constraintCount = count => waitText('[data-slot="memory"]', '已启用 ' + (4 + count) + ' 条');
    const duplicateFact = '我每周四和同事核对交付清单。';
    for (const content of [
      '我通常在下午整理项目记录。',
      '团队把调研材料放在同一份项目备忘里。',
      duplicateFact,
      '我会用书签标记需要回看的访谈。',
    ]) await ipc('save_memory', { memory: {
      id: randomUUID(), scope: 'global', category: 'fact', content,
      importance: 5, source: 'user', userConfirmed: true,
    } });
    await ipc('save_memory', { memory: {
      id: randomUUID(), scope: 'global', category: 'knowledge',
      content: '# 项目速查\n每周四核对交付清单。', importance: 5, source: 'user',
      isPermanent: true, userConfirmed: true,
    } });
    await nav.click();
    assert.equal(await (await slot('参考资料')).getAttribute('aria-selected'), 'true');
    assert.equal((await browser.$$('[aria-label="资料库分类"] [role="tab"]')).length, 5);
    await setTheme(false);
    await waitText('.knowledge-entry', '项目速查');
    await constraintCount(initialCount);
    await waitText('[data-slot="skills"]', '已启用 1 项');
    await waitText('[data-slot="connections"]', '1');
    await screenshot('default.png');

    await openSlot('性格设置');
    await browser.$('button=添加性格').click();
    await (await dialog()).$('input').setValue('温和的搭档');
    await (await dialog()).$('textarea').setValue('先听用户说完，再一起整理下一步。');
    await (await dialog()).$('button=保存').click();
    const card = await browser.$('article[aria-label="温和的搭档"]');
    await card.$('button=换用').click();
    await waitText('[data-slot="persona"]', '温和的搭档');
    assert.equal(await browser.$('article[aria-label="温和的搭档"]').getAttribute('data-equipped'), 'true');
    await browser.$('.loadout-persona-scenarios').$('button=日常').click();
    const trialQuestion = await browser.$('.loadout-persona-question textarea');
    assert.match(await trialQuestion.getValue(), /今天有点累/);
    await trialQuestion.setValue('今天的事有点多，你会和我从哪里开始？');
    await screenshot('persona.png');

    await openMemory('constraints');
    const originalRule = '给同事写周报时先交代背景。';
    const correctedRule = '给第一次参与项目的新同事写进度简报时，开头先交代一句项目背景，再说明本周进展、仍需协调的事项和下一步行动。';
    await browser.$('button=添加约定').click();
    const addedRule = await submitMemory(originalRule);
    await constraintCount(initialCount + 1);
    await addedRule.$('button[aria-label^="编辑约定："]').click();
    assert.equal(await (await dialog()).$('button=取消').isExisting(), false);
    await (await dialog()).$('button[aria-label="关闭"]').click();
    await (await dialog()).waitForExist({ reverse: true });
    await (await memoryRow(originalRule)).$('button[aria-label^="编辑约定："]').click();
    await (await dialog()).$('textarea').setValue('等待验证的临时文字。');
    await browser.keys([Key.Control, 'k']);
    assert.equal(await (await browser.$$('[aria-modal="true"]')).length, 1);
    assert.equal(await (await dialog()).$('textarea').getValue(), '等待验证的临时文字。');
    await (await dialog()).$('button[aria-label="关闭"]').click();
    await (await dialog()).$('button=继续编辑').waitForDisplayed();
    await screenshot('dirty-close.png');
    await (await dialog()).$('button=继续编辑').click();
    assert.equal(await (await dialog()).$('textarea').getValue(), '等待验证的临时文字。');
    await (await dialog()).$('button[aria-label="关闭"]').click();
    await (await dialog()).$('button=舍弃').click();
    await (await dialog()).waitForExist({ reverse: true });
    const ruleSearch = await browser.$('input[aria-label="搜索约定"]');
    await ruleSearch.setValue('周报');
    await browser.waitUntil(async () => (await browser.$$('.library-memory li')).length === 1);
    await (await memoryRow(originalRule)).$('button[aria-label^="编辑约定："]').click();
    await (await dialog()).$('textarea').setValue(correctedRule);
    await screenshot('edit.png');
    await browser.keys([Key.Control, 's']);
    await (await dialog()).waitForExist({ reverse: true });
    assert.equal(await ruleSearch.getValue(), '周报');
    await waitText('.library-memory-saved-outside', '已保存 · 不符合当前筛选');
    assert.equal(await ruleSearch.isFocused(), true);
    await browser.$('button=定位已保存条目').click();
    assert.equal(await ruleSearch.getValue(), '');
    await memoryRow(correctedRule);
    const ruleSwitch = async () => (await memoryRow(correctedRule)).$('[role="switch"]');
    await (await ruleSwitch()).click();
    await constraintCount(initialCount);
    assert.equal(await (await ruleSwitch()).isSelected(), false);
    await (await ruleSwitch()).click();
    await constraintCount(initialCount + 1);
    assert.equal(await (await ruleSwitch()).isSelected(), true);
    await ruleSearch.setValue('进度简报');
    await browser.waitUntil(async () => (await browser.$$('.library-memory li')).length === 1);
    assert.match(await (await memoryRow(correctedRule)).getText(), /第一次参与/);
    await ruleSearch.clearValue();
    await browser.waitUntil(async () => (await browser.$$('.library-memory li')).length === initialCount + 1);
    await screenshot('agreements.png');
    await (await memoryRow(correctedRule)).$('button[aria-label^="查看来源："]').click();
    await waitText('.library-memory-inspector blockquote', originalRule);
    assert.equal(await (await memoryRow(correctedRule)).getAttribute('data-selected'), 'true');
    assert.equal(await browser.execute(() => {
      const inspector = document.querySelector('.library-memory-inspector').getBoundingClientRect();
      const formation = document.querySelector('.library-formation').getBoundingClientRect();
      return inspector.top >= formation.bottom;
    }), true);
    await screenshot('inspector.png');
    await setTheme(true);
    const darkScroll = await browser.execute(() => {
      document.querySelector('.main-with-nav').scrollTop = 0;
      return document.scrollingElement.scrollTop;
    });
    assert.equal(darkScroll, 0, 'Changing the theme should keep the application frame in view');
    await screenshot('desktop-dark.png');
    await setTheme(false);
    await browser.$('.library-memory-inspector button[aria-label="关闭详情"]').click();
    await browser.$('.library-memory-inspector').waitForExist({ reverse: true });
    const savedRule = (await ipc('get_library_rules')).find(rule => rule.content === correctedRule);
    assert.ok(savedRule);
    assert.equal(savedRule.content, correctedRule);
    assert.equal(savedRule.original, originalRule);

    await openMemory('facts');
    const oldFact = '我在项目里负责产品设计。';
    const fact = '我在项目里负责用户研究。';
    await browser.$('button=补充事实').click();
    await chooseScope(await dialog(), 'global');
    const addedFact = await submitMemory(oldFact);
    await addedFact.$('button[aria-label^="更正事实："]').click();
    await (await dialog()).$('textarea').setValue(duplicateFact);
    await (await dialog()).$('button=保存').click();
    await waitText('[role="dialog"]', '已有相同正文的记忆');
    assert.equal(await (await dialog()).$('textarea').getValue(), duplicateFact);
    await screenshot('save-failure.png');
    await submitMemory(fact);
    const factSearch = await browser.$('input[aria-label="搜索关于我"]');
    await factSearch.setValue('用户研究');
    await browser.waitUntil(async () => (await browser.$$('.library-memory li')).length === 1);
    await (await memoryRow(fact)).$('button[aria-label^="查看来源："]').click();
    await waitText('.library-memory-inspector blockquote', oldFact);
    await screenshot('about-me.png');
    await browser.$('.library-memory-inspector button[aria-label="关闭详情"]').click();
    const memories = await ipc('get_memories');
    assert.ok(memories.some(item => item.category === 'fact' && item.content === fact && item.scope === 'global'));
    await factSearch.clearValue();
    await browser.$('[aria-label^="筛选记忆范围"]').click();
    await browser.$('[data-scope-option="daily"]').click();
    await browser.$('.library-memory .library-scope-control input[type=checkbox]').click();
    await waitText('.library-memory-status', '没有匹配的条目');
    await browser.$('button=补充事实').click();
    await waitText('.library-memory-editor .library-scope-editor', '日常');
    const dailyFact = '我在日常记录里整理水彩笔记。';
    const manual = await submitMemory(dailyFact);
    assert.match(await manual.getText(), /仅手动查看/);
    assert.equal(await manual.$('[role=switch]').isExisting(), false);
    assert.ok((await ipc('get_memories')).some(item => item.content === dailyFact && item.scope === 'daily'));
    await browser.$('.library-memory [aria-label="清除范围筛选"]').click();
    await browser.waitUntil(async () => (await browser.$$('.library-memory-list > li')).length === 6);
    const aligned = await browser.execute(() => {
      const rows = [...document.querySelectorAll('.library-memory-list > li')];
      return ['.library-memory-row-copy', '.library-row-scope', '.library-memory-row-actions .ui-icon-button'].every(selector => {
        const positions = rows.map(row => row.querySelector(selector).getBoundingClientRect().left);
        return Math.max(...positions) - Math.min(...positions) < 1;
      });
    });
    assert.ok(aligned, 'Manual records and switches must keep the same action columns.');
    await screenshot('scope-columns.png');

    await openSlot('参考资料');
    await browser.$('button=添加资料').click();
    await browser.$('#knowledge-draft').setValue('# 项目备忘\n每周五整理访谈结果。');
    await browser.$('button=保存资料').click();
    await browser.$('.knowledge-entry*=项目备忘').click();
    await waitText('.knowledge-detail', '每周五整理访谈结果。');
    await waitText('.knowledge-access', '仅手动查看');
    await browser.$('.knowledge-detail').$('button=编辑').click();
    await chooseScope(await dialog(), 'global');
    await browser.keys([Key.Escape]);
    await (await dialog()).$('button=继续编辑').click();
    await (await dialog()).$('button=保存').click();
    await (await dialog()).waitForExist({ reverse: true });
    await waitText('.knowledge-access', '可查阅');
    await browser.$('button=收起资料').click();
    await waitText('.knowledge-access', '已收起');
    await browser.$('button=恢复查阅').click();
    await waitText('.knowledge-access', '可查阅');
    assert.ok((await ipc('get_memories')).some(item => item.content.includes('每周五整理访谈结果')
      && item.scope === 'global' && item.forget_stage === 'active'));

    await openSlot('技能');
    const enabled = await browser.$('[role="switch"][aria-label="启用周报整理"]');
    await enabled.waitForDisplayed({ timeout: 10_000 });
    assert.equal(await enabled.getAttribute('aria-checked'), 'true');
    await enabled.click();
    await browser.waitUntil(async () => await enabled.getAttribute('aria-checked') === 'false');
    assert.ok((await ipc('get_skills')).some(item => item.name === '周报整理' && item.enabled === false));
    await waitText('[data-slot="skills"]', '暂无启用技能');
    await enabled.click();
    await waitText('[data-slot="skills"]', '已启用 1 项');

    await openSlot('应用连接');
    await browser.$('button=连接并检测').click();
    await waitText('.library-ext-item', '检测通过');
    await browser.$('.library-ext-open').click();
    await waitText('[role="dialog"]', 'angelbot_e2e_ping');
    await (await dialog()).$('button=关闭').click();
    assert.equal((await ipc('get_mcp_server_status', { serverId })).status, 'running');
    await ipc('stop_mcp_server', { serverId });
    await browser.$('button=管理连接').click();
    const settings = await browser.$('.settings-modal');
    const enableLabel = await settings.$('label=启用 项目笔记');
    await enableLabel.waitForDisplayed();
    await enableLabel.click();
    await waitText('[data-slot="connections"]', '启用 0');
    await settings.$('button[aria-label="关闭"]').click();
    await waitText('.library-ext-list', '已停用');

    await openMemory('constraints');
    await memoryRow(correctedRule);
    const layout = async () => browser.execute(rule => {
      const page = document.querySelector('.library-page');
      page.scrollTop = 0;
      const text = [...page.querySelectorAll('.library-memory-row-copy > p')].find(row => row.textContent === rule);
      const stage = page.querySelector('.library-formation');
      const image = stage.querySelector('img');
      return { viewport: window.innerWidth, width: page.clientWidth,
        scrollWidth: page.scrollWidth, textWidth: text.clientWidth, textScrollWidth: text.scrollWidth,
        textHeight: text.clientHeight, lineHeight: parseFloat(getComputedStyle(text).lineHeight),
        stageWidth: stage.getBoundingClientRect().width, stageHeight: stage.getBoundingClientRect().height,
        bodyFont: getComputedStyle(text).fontSize, imageReady: image.complete && image.naturalWidth > 0 };
    }, correctedRule);
    const wide = await layout();
    assert.ok(wide.imageReady && wide.stageWidth > 0);
    await browser.setWindowSize(680, 760);
    await browser.waitUntil(async () => (await layout()).stageWidth < 720, { timeout: 8_000 });
    const narrow = await layout();
    assert.ok(narrow.scrollWidth <= narrow.width + 1 && narrow.textScrollWidth <= narrow.textWidth + 1, JSON.stringify(narrow));
    assert.ok(narrow.textHeight >= narrow.lineHeight * 1.9, JSON.stringify(narrow));
    // WebView2 briefly paints a resize overlay outside the document.
    await browser.pause(1200);
    await screenshot('narrow.png');
    const narrowRule = await memoryRow(correctedRule);
    await narrowRule.scrollIntoView({ block: 'center' });
    await screenshot('narrow-rule.png');
    await narrowRule.$('button[aria-label^="查看来源："]').click();
    await waitText('[role="dialog"] blockquote', originalRule);
    await screenshot('narrow-source.png');
    await (await dialog()).$('button=关闭').click();

    await openSlot('参考资料');
    const search = await browser.$('input[aria-label="搜索资料"]');
    await search.setValue('项目备忘');
    await waitText('.knowledge-entry', '项目备忘');
    await browser.$('.knowledge-entry').click();
    await browser.$('button=编辑').click();
    const referenceEditor = await dialog();
    assert.equal((await referenceEditor.$$('button[aria-label="关闭"]')).length, 1);
    await referenceEditor.$('textarea').setValue('# 交付备忘\n周二核对访谈结论。');
    await screenshot('reference-editor-narrow.png');
    await referenceEditor.$('button=保存').click();
    await waitText('.knowledge-detail .knowledge-markdown', '周二核对访谈结论。');
    assert.equal(await browser.$('.knowledge-detail h3').getText(), '交付备忘');
    await browser.$('button=返回列表').click();
    await waitText('.knowledge-entry[aria-pressed="true"]', '交付备忘');
    assert.equal(await search.getValue(), '');
    // A fresh catalogue read brings the two local fixture projects into the picker.
    for (const folder of ['mobile', 'web']) {
      const path = join(evidence, 'fixture', folder);
      await mkdir(path, { recursive: true });
      await ipc('create_project_workspace', { path, name: '星图' });
    }
    const projects = (await ipc('get_workspaces')).filter(ws => ws.kind === 'project' && ws.name === '星图');
    assert.equal(projects.length, 2);
    const mobile = projects.find(ws => ws.rootPath.endsWith('mobile'));
    assert.ok(mobile);
    await browser.setWindowSize(1440, 920);
    await browser.refresh();
    const library = await libraryNavigation();
    await library.click();
    const scopeButton = await browser.$('[aria-label^="筛选参考资料范围"]');
    await scopeButton.click();
    const projectSearch = await browser.$('.library-scope-picker input[aria-label="搜索项目"]');
    await projectSearch.setValue('星图');
    await waitText('.library-scope-picker', 'mobile');
    await waitText('.library-scope-picker', 'web');
    await screenshot('scope-projects.png');
    await projectSearch.setValue('mobile');
    const option = await browser.$('[data-scope-option="project:' + mobile.id + '"]');
    await option.waitForDisplayed();
    await projectSearch.click();
    await browser.keys([Key.ArrowDown]);
    await browser.waitUntil(async () => option.isFocused(), { timeoutMsg: 'The mobile project did not receive keyboard focus.' });
    // The embedded driver dispatches synthetic keys, which do not trigger
    // a focused button's native click. Exercise the picker's own Enter handler.
    await projectSearch.click();
    await browser.keys([Key.Enter]);
    await projectSearch.waitForExist({ reverse: true });
    assert.match(await scopeButton.getText(), /星图.*mobile/);
    await browser.$('button=添加资料').click();
    await waitText('.knowledge-add-form .library-scope-editor', 'mobile');
    await browser.$('#knowledge-draft').setValue('# 触屏手势');
    await browser.$('button=保存资料').click();
    await waitText('.knowledge-detail', '触屏手势');
    assert.ok((await ipc('get_memories')).some(item => item.content === '# 触屏手势'
      && item.scope === 'project:' + mobile.id));
    await writeFile(join(evidence, 'acceptance.md'), [
      '# 晨光资料库桌面验收', '', '在隔离版 Windows AngelBot 上逐类操作，回读合成资料的实际存储。',
      '', '- 性格：添加并换用「温和的搭档」，卡片和槽位同步。选择日常示例后可替换为自己的试答问题。',
      '- 约定：列表中添加、修改并搜索周报约定，槽位数量同步。宽窗口的来源在下方详情区，窄窗口使用对话框，两处都能核对最初原话。',
      '- 关于我：补充并更正分工，搜索定位事实，在详情区核对最初内容。',
      '- 仅手动查看的条目与通用条目操作对齐。日常事实默认限定，在同名项目中按路径选择资料范围并核对保存的项目标识。',
      '- 资料仅修改范围时也有草稿保护。明确改为通用后能收起和恢复查阅。',
      '- 单字段编辑检验标题栏保存和关闭。无修改直接关闭，有修改可以继续编辑或舍弃，Ctrl+S 完成实际保存。重复事实被本机拒绝后保留输入，改成新正文后保存成功。',
      '- 隔离旅程延后首个真实读取以拍下加载状态，查询返回后显示空列表。填入十二条约定后检验搜索及密集列表。',
      '- 参考资料：窄窗口搜索「项目备忘」并改名，保存后读到新正文，返回列表仍选中「交付备忘」。',
      '- 技能：停用和重新启用后槽位展示与实际开关一致。',
      '- 应用连接：实际启动本地标准输入输出 MCP 测试服务，检测到工具并核对运行状态。从设置停用后回到资料库，槽位与连接列表自动更新。',
      '', '[手动条目与开关](scope-columns.png) · [同名项目](scope-projects.png)',
      '', `[默认资料库](default.png) · [性格设置](persona.png) · [约定列表](agreements.png) · [来源详情](inspector.png) · [编辑约定](edit.png) · [关于我](about-me.png)`,
      '', `[深色布局](desktop-dark.png) · [窄窗口](narrow.png) · [窄窗长约定](narrow-rule.png) · [窄窗来源](narrow-source.png)`,
      '', `[加载](loading.png) · [空列表](empty.png) · [未保存时关闭](dirty-close.png) · [保存失败](save-failure.png)`,
      '', `宽窗口资料库 ${wide.width}px，配装区 ${Math.round(wide.stageHeight)}px。窄窗口资料库 ${narrow.width}px，配装区 ${Math.round(narrow.stageHeight)}px。约定正文 ${wide.bodyFont}，窄窗至少两行且无横向溢出。`,
      '', '仅使用合成数据；未调用线上模型或用户的 MCP 服务。', '',
    ].join('\n'));
  }).timeout(180_000);
});
