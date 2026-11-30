import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '../invoke';
import { chatgptPlanStatus, chatgptPlanSignIn, chatgptPlanChangeAccount, chatgptPlanCancelSignIn, chatgptPlanDisconnect, chatgptPlanModels, draftPersonalityCard, matchPersonalityDirection, previewPersonalityCard, testModelConnection } from './settings';

vi.mock('../invoke', () => ({ invoke: vi.fn() }));

it('keeps a missing personality match as a successful null result', async () => {
  vi.mocked(invoke).mockResolvedValueOnce(null);
  await expect(matchPersonalityDirection('保留 Markdown 标题')).resolves.toBeNull();
  expect(invoke).toHaveBeenLastCalledWith('match_personality_direction', { description: '保留 Markdown 标题' });
});

it('sends the unsaved card with a discussion or a separate preview', async () => {
  const currentCard = { name: '小岚', interactionHabits: '先听完', dialogueExamples: '我听见了。' };
  const discussion = { currentCard, messages: [{ role: 'user' as const, content: '希望你先接一句吐槽。' }] };
  const proposal = { reply: '可以这么写。', proposal: { interactionHabits: '吐槽先接话。' } };
  vi.mocked(invoke).mockResolvedValueOnce(proposal);
  await expect(draftPersonalityCard(discussion)).resolves.toEqual(proposal);
  expect(invoke).toHaveBeenLastCalledWith('draft_personality_card', { req: discussion });

  const preview = { currentCard, message: '我今天真忙。' };
  vi.mocked(invoke).mockResolvedValueOnce({ reply: '辛苦了。' });
  await expect(previewPersonalityCard(preview)).resolves.toEqual({ reply: '辛苦了。' });
  expect(invoke).toHaveBeenLastCalledWith('preview_personality_card', { req: preview });
});

it('sends unaccepted suggestions separately and returns the latest candidate set', async () => {
  const req = {
    currentCard: { interactionHabits: '说完再回', dialogueExamples: '原卡示例' },
    messages: [{ role: 'user' as const, content: '取消上次的示例候选，保留相处习惯候选。' }],
    pendingProposal: { interactionHabits: '吐槽先接话', dialogueExamples: '上次示例候选' },
  };
  const result = { reply: '示例候选已撤回。', proposal: { interactionHabits: '吐槽先接话' } };
  vi.mocked(invoke).mockResolvedValueOnce(result);

  await expect(draftPersonalityCard(req)).resolves.toEqual(result);
  expect(invoke).toHaveBeenLastCalledWith('draft_personality_card', { req });
});

describe('ChatGPT plan command contracts', () => {
  beforeEach(() => vi.mocked(invoke).mockReset());
  it('keeps all credential operations in no-argument backend commands', async () => {
    for (const [call, command] of [
      [chatgptPlanStatus, 'chatgpt_plan_status'], [chatgptPlanSignIn, 'chatgpt_plan_sign_in'],
      [chatgptPlanChangeAccount, 'chatgpt_plan_change_account'],
      [chatgptPlanCancelSignIn, 'chatgpt_plan_cancel_sign_in'], [chatgptPlanDisconnect, 'chatgpt_plan_disconnect'],
      [chatgptPlanModels, 'chatgpt_plan_models'],
    ] as const) {
      await call();
      expect(invoke).toHaveBeenLastCalledWith(command);
    }
  });
  it('tests the complete unsaved model configuration through the model factory', async () => {
    const config = { provider: 'openai', model: 'selected-model', base_url: 'https://api.openai.com/v1', api_key: '', max_tokens: 4096, temperature: 0.7, protocol: 'openai_responses' as const, auth_mode: 'chatgpt_plan' as const, credential_ref: 'opaque-ref' };
    vi.mocked(invoke).mockResolvedValue({ toolRoundTrip: 'verified' });
    await expect(testModelConnection(config)).resolves.toEqual({ toolRoundTrip: 'verified' });
    expect(invoke).toHaveBeenCalledWith('test_model_connection', { config });
  });
});
