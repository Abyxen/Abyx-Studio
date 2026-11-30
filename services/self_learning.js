'use strict';

const ExecutionLogger = require('../agent/execution_logger');

const PREFERENCE_PATTERNS = [
  /\b(remember|always|never|from now on|i prefer|my preferred|don't ever|do not ever|use .+ instead of)\b/i,
  /\b(my name is|call me|i use windows|i use linux|i use mac|my gpu is|my laptop has)\b/i
];

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(p => (typeof p === 'string' ? p : (p?.text || ''))).join(' ');
  }
  return '';
}

/**
 * Retrieve relevant persistent & project memories and inject them into the
 * system context so the AI recalls past preferences, corrections, and solutions.
 */
function augmentMessagesWithLearnedMemory(messages = [], { memoryManager, projectId = 'default_project', limit = 5 } = {}) {
  if (!memoryManager || !Array.isArray(messages) || messages.length === 0) return messages;

  const lastUser = [...messages].reverse().find(m => m?.role === 'user');
  const query = extractText(lastUser?.content).trim();
  if (!query || query.length < 4) return messages;

  let hits = [];
  try {
    hits = memoryManager.searchMemory({
      query: query.slice(0, 400),
      projectId,
      level: 'all',
      limit,
      minScore: 0.12
    }) || [];
  } catch (_) {
    return messages;
  }

  if (!hits.length) return messages;

  const lines = hits.map(h => {
    const clean = ExecutionLogger.scrub(String(h.content || '')).replace(/\s+/g, ' ').trim().slice(0, 220);
    return `- [${h.level}/${h.category}] ${clean}`;
  });
  const memoryBlock = `<learned_memory>\nRelevant facts & preferences learned from prior sessions:\n${lines.join('\n')}\n</learned_memory>`;

  const cloned = messages.map(m => ({ ...m }));
  const sysIdx = cloned.findIndex(m => m?.role === 'system');
  if (sysIdx >= 0) {
    const existing = extractText(cloned[sysIdx].content);
    if (!existing.includes('<learned_memory>')) {
      cloned[sysIdx].content = `${existing}\n\n${memoryBlock}`.trim();
    }
  } else {
    cloned.unshift({ role: 'system', content: memoryBlock });
  }
  return cloned;
}

/**
 * Learn durable preferences, corrections, and verified task solutions after a turn.
 */
function learnFromInteraction({
  userMessage = '',
  assistantReply = '',
  memoryManager,
  projectId = 'default_project',
  agentId = 'assistant',
  verified = false
} = {}) {
  if (!memoryManager || typeof memoryManager.createMemory !== 'function') return { learned: 0 };

  const cleanUser = ExecutionLogger.scrub(extractText(userMessage)).trim();
  const cleanReply = ExecutionLogger.scrub(extractText(assistantReply)).trim();
  let learned = 0;

  // 1. Capture explicit user preferences / corrections / instructions persistently
  if (cleanUser.length >= 12 && cleanUser.length <= 1200 && PREFERENCE_PATTERNS.some(re => re.test(cleanUser))) {
    const res = memoryManager.createMemory({
      level: 'persistent',
      category: 'instructions',
      title: `User preference: ${cleanUser.slice(0, 50)}`,
      content: cleanUser,
      tags: ['user-preference', 'self-learning'],
      projectId,
      agentId,
      approved: true
    });
    if (res?.ok && !res.ignored) learned++;
  }

  // 2. Capture verified autonomous task solutions or substantive technical answers
  if (verified && cleanUser.length >= 15 && cleanReply.length >= 80) {
    const summary = `Goal: ${cleanUser.slice(0, 180)} -> Outcome: ${cleanReply.slice(0, 300)}`;
    const res = memoryManager.createMemory({
      level: 'project',
      category: 'technical_knowledge',
      title: `Verified solution: ${cleanUser.slice(0, 50)}`,
      content: summary,
      tags: ['verified-solution', 'self-learning'],
      projectId,
      agentId
    });
    if (res?.ok && !res.ignored) learned++;
  }

  return { learned };
}

module.exports = {
  augmentMessagesWithLearnedMemory,
  learnFromInteraction
};
