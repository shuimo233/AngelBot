/**
 * Unit tests for memory commands API
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { invoke } from '../invoke';

// Mock the invoke function
vi.mock('../invoke', () => ({
  invoke: vi.fn(),
}));

import {
  getMemories,
  getLearnedPreferences,
  dismissLearnedPreference,
  saveMemory,
  deleteMemory,
  updateMemoryFrequency,
  decayMemories,
  setMemoryPermanent,
  updateMemory,
  findRelatedMemories,
  getMemoryHistory,
  replaceMemory,
  findRelevantMemories,
  findRelevantMemoriesByTime,
  updateMemoryEmbedding,
  summarizeMemoryContent,
  truncateMemoryContent,
  processForgettingStage,
  runBatchForgetting,
  getMemoryStats,
  runEvolutionReview,
  getEvolutionProposals,
  acceptEvolutionProposal,
  rejectEvolutionProposal,
  calculateMemoryScore,
  shouldForget,
  DEFAULT_MEMORY_CONFIG,
} from './memory';

describe('Memory Commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Basic Operations', () => {
    it('lists learned habits and dismisses one using the native command contract', async () => {
      const habits = [{ id: 'habit-1', content: '喜欢简洁的问候', ready: true, updatedAt: 1 }];
      vi.mocked(invoke).mockResolvedValueOnce(habits).mockResolvedValueOnce(undefined);
      expect(await getLearnedPreferences()).toEqual(habits);
      await dismissLearnedPreference('habit-1');
      expect(invoke).toHaveBeenNthCalledWith(1, 'get_learned_preferences', { query: '' });
      expect(invoke).toHaveBeenNthCalledWith(2, 'dismiss_learned_preference', { id: 'habit-1' });
      await getLearnedPreferences(' 露营 ');
      expect(invoke).toHaveBeenNthCalledWith(3, 'get_learned_preferences', { query: '露营' });
    });

    it('should get memories', async () => {
      const mockMemories = [
        {
          id: 'mem-1',
          scope: 'global',
          category: 'fact',
          content: 'Test memory',
          importance: 5,
          source: 'test',
          frequency: 3,
          last_mentioned: Date.now(),
          is_permanent: false,
          embedding: null,
          decay_factor: 1,
          forget_stage: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockMemories);

      const result = await getMemories();
      expect(result).toEqual(mockMemories);
      expect(invoke).toHaveBeenCalledWith('get_memories');
    });

    it('should save memory', async () => {
      const memory = {
        id: 'mem-new',
        scope: 'global',
        category: 'fact',
        content: 'New memory',
        importance: 5,
        source: 'user',
        isPermanent: true,
        userConfirmed: true,
      };

      vi.mocked(invoke).mockResolvedValueOnce(memory.id);
      expect(await saveMemory(memory)).toBe(memory.id);
      expect(invoke).toHaveBeenCalledWith('save_memory', { memory });
    });

    it('should delete memory', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      await deleteMemory('mem-1');
      expect(invoke).toHaveBeenCalledWith('delete_memory', { id: 'mem-1' });
    });
  });

  describe('Frequency Decay', () => {
    it('should update memory frequency', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      const updates = [
        { memory_id: 'mem-1', similarity_score: 0.8 },
        { memory_id: 'mem-2', similarity_score: 0.5 },
      ];

      await updateMemoryFrequency(updates);
      expect(invoke).toHaveBeenCalledWith('update_memory_frequency', { updates });
    });

    it('should decay memories', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(5);

      const result = await decayMemories();
      expect(result).toBe(5);
      expect(invoke).toHaveBeenCalledWith('decay_memories');
    });

    it('should set memory permanent', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      await setMemoryPermanent('mem-1', true);
      expect(invoke).toHaveBeenCalledWith('set_memory_permanent', { id: 'mem-1', permanent: true });
    });

    it('should update memory fields', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      const req = {
        id: 'mem-1',
        scope: 'global',
        category: 'preference',
        content: 'Updated memory',
        importance: 8,
        isPermanent: true,
      };

      await updateMemory(req);
      expect(invoke).toHaveBeenCalledWith('update_memory', { req });
    });

    it('uses typed memory review and history commands', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        { memory_id: 'mem-2', content: 'Similar', source: 'user', updated_at: 1 },
      ]);
      await findRelatedMemories('mem-1');
      expect(invoke).toHaveBeenCalledWith('find_related_memories', { memory_id: 'mem-1' });

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        { id: 'h1', memoryId: 'mem-1', operation: 'update', previousContent: 'a', newContent: 'b', details: null, createdAt: 1 },
      ]);
      await getMemoryHistory('mem-1');
      expect(invoke).toHaveBeenCalledWith('get_memory_history', { memory_id: 'mem-1' });

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
      const req = { sourceId: 'mem-2', sourceContent: 'old', targetId: 'mem-1', targetContent: 'current' };
      await replaceMemory(req);
      expect(invoke).toHaveBeenCalledWith('replace_memory', { req });
    });
  });

  describe('Vector Operations', () => {
    it('should find relevant memories', async () => {
      const mockResults = [
        { memory_id: 'mem-1', similarity: 0.9, should_activate: true },
        { memory_id: 'mem-2', similarity: 0.6, should_activate: false },
      ];

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockResults);

      const result = await findRelevantMemories('test query', 10, 0.7);
      expect(result).toEqual(mockResults);
      expect(invoke).toHaveBeenCalledWith('find_relevant_memories', {
        queryText: 'test query',
        topK: 10,
        threshold: 0.7,
      });
    });

    it('should find relevant memories by time', async () => {
      const mockResults: [string, number][] = [['mem-1', 0.8], ['mem-2', 0.5]];

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockResults);

      const result = await findRelevantMemoriesByTime(5);
      expect(result).toEqual(mockResults);
      expect(invoke).toHaveBeenCalledWith('find_relevant_memories_by_time', { topK: 5 });
    });

    it('passes the memory ID to the native embedding command', async () => {
      await updateMemoryEmbedding('mem-1', 'Tea');
      expect(invoke).toHaveBeenCalledWith('update_memory_embedding', { memoryId: 'mem-1', content: 'Tea' });
    });
  });

  describe('Batch Operations', () => {
    it('passes the native named arguments for individual forgetting operations', async () => {
      await summarizeMemoryContent('mem-1', 'Tea');
      await truncateMemoryContent('mem-1', 'Tea', 0.5);
      await processForgettingStage('mem-1', 'archived', false);
      expect(invoke).toHaveBeenNthCalledWith(1, 'summarize_memory_content', {
        memoryId: 'mem-1', currentContent: 'Tea',
      });
      expect(invoke).toHaveBeenNthCalledWith(2, 'truncate_memory_content', {
        memoryId: 'mem-1', currentContent: 'Tea', keepRatio: 0.5,
      });
      expect(invoke).toHaveBeenNthCalledWith(3, 'process_forgetting_stage', {
        memoryId: 'mem-1', targetStage: 'archived', useLlm: false,
      });
    });

    it('should run batch forgetting', async () => {
      const mockResult = {
        decayed: 10,
        summarized: 2,
        archived: 1,
        deleted: 0,
      };

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockResult);

      const result = await runBatchForgetting(30, 90);
      expect(result).toEqual(mockResult);
      expect(invoke).toHaveBeenCalledWith('run_batch_forgetting', {
        archiveThreshold: 30,
        deleteThreshold: 90,
      });
    });

    it('should get memory stats', async () => {
      const mockStats = {
        total: 100,
        active: 80,
        summarized: 10,
        archived: 5,
        deleted: 3,
        permanent: 2,
        withEmbeddings: 50,
      };

      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockStats);

      const result = await getMemoryStats();
      expect(result).toEqual(mockStats);
      expect(invoke).toHaveBeenCalledWith('get_memory_stats');
    });
  });

  describe('Evolution Proposals', () => {
    it('should run evolution review into proposals', async () => {
      const mockResult = {
        new_memories: [{ category: 'preference', content: '用户喜欢 Rust', importance: 8 }],
        preferences_json: null,
        summary: '学到用户喜欢 Rust',
        total_stored: 0,
        proposalsCreated: 1,
      };
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(mockResult);

      const result = await runEvolutionReview('session-1', 20);
      expect(result).toEqual(mockResult);
      expect(invoke).toHaveBeenCalledWith('run_evolution_review', {
        sessionId: 'session-1',
        messageCount: 20,
      });
    });

    it('should get pending evolution proposals by default', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue([]);

      await getEvolutionProposals();
      expect(invoke).toHaveBeenCalledWith('get_evolution_proposals', { status: 'pending' });
    });

    it('should accept an evolution proposal', async () => {
      const proposal = {
        id: 'p1',
        proposalType: 'memory',
        sessionId: null,
        category: 'fact',
        content: '用户喜欢 Rust',
        importance: 8,
        preferencesJson: null,
        summary: null,
        source: 'test',
        status: 'accepted',
        createdAt: 1,
        reviewedAt: 2,
      };
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue(proposal);

      const req = { id: 'p1', content: '用户非常喜欢 Rust', importance: 9, permanent: true };
      const result = await acceptEvolutionProposal(req);
      expect(result).toEqual(proposal);
      expect(invoke).toHaveBeenCalledWith('accept_evolution_proposal', { req });
    });

    it('should reject an evolution proposal', async () => {
      (invoke as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'p1', status: 'rejected' });

      await rejectEvolutionProposal('p1');
      expect(invoke).toHaveBeenCalledWith('reject_evolution_proposal', { id: 'p1' });
    });
  });

  describe('Utility Functions', () => {
    it('should calculate memory score', () => {
      expect(calculateMemoryScore(10, 0.9)).toBe(9);
      expect(calculateMemoryScore(5, 0.5)).toBe(2.5);
      expect(calculateMemoryScore(0, 1.0)).toBe(0);
    });

    it('should check if should forget - permanent', () => {
      expect(shouldForget(1, 0.1, true)).toBe(false);
    });

    it('should check if should forget - high score', () => {
      expect(shouldForget(10, 0.9, false)).toBe(false);
    });

    it('should check if should forget - low score', () => {
      expect(shouldForget(1, 0.1, false)).toBe(true);
    });

    it('should have correct default config', () => {
      expect(DEFAULT_MEMORY_CONFIG.similarity_threshold).toBe(0.7);
      expect(DEFAULT_MEMORY_CONFIG.base_decay_rate).toBe(0.9);
      expect(DEFAULT_MEMORY_CONFIG.forget_threshold).toBe(0.5);
      expect(DEFAULT_MEMORY_CONFIG.enable_vector).toBe(false);
    });
  });
});
