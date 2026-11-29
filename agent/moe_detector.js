'use strict';

const fs = require('node:fs');

/**
 * Architecture-Aware MoE (Mixture of Experts) Detector
 *
 * Primary check: Inspects GGUF binary header metadata for expert_count,
 * expert_used_count, or known MoE general.architecture values.
 * Secondary check: Pattern matches model ID / filename / path heuristics.
 * Defaults to Dense ('llama') if no MoE indicators are found.
 */

const MOE_ARCHITECTURES = new Set([
  'inkling2_loop',
  'qwen2_moe',
  'qwen2moe',
  'deepseek2',
  'deepseek3',
  'mixtral',
  'dbrx',
  'granite_moe',
  'granitemoe'
]);

const MOE_NAME_REGEX = /\b(inkling|mixtral|moe|deepseek-v[23]|dbrx|qwen.*moe)\b/i;

const GGUF_TYPE_SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const GGUF_UINT32 = 4;
const GGUF_INT32 = 5;
const GGUF_STRING = 8;
const GGUF_ARRAY = 9;
const GGUF_UINT64 = 10;
const GGUF_INT64 = 11;
const HEADER_READ_BYTES = 4 * 1024 * 1024;

function readNumericValue(buffer, type, offset) {
  switch (type) {
    case 0: return buffer.readUInt8(offset);
    case 1: return buffer.readInt8(offset);
    case 2: return buffer.readUInt16LE(offset);
    case 3: return buffer.readInt16LE(offset);
    case GGUF_UINT32: return buffer.readUInt32LE(offset);
    case GGUF_INT32: return buffer.readInt32LE(offset);
    case GGUF_UINT64: return Number(buffer.readBigUInt64LE(offset));
    case GGUF_INT64: return Number(buffer.readBigInt64LE(offset));
    default: return null;
  }
}

/**
 * Parse GGUF binary header KV pairs for MoE indicators without loading weights.
 */
function readGgufMoeMetadata(filePath) {
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
    return null;
  }

  let buffer;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(HEADER_READ_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
      buffer = buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return null;
  }

  if (buffer.length < 24 || buffer.toString('latin1', 0, 4) !== 'GGUF') {
    return null;
  }

  let offset = 16; // magic (4) + version (4) + tensor_count (8)
  const kvCount = Number(buffer.readBigUInt64LE(offset));
  offset += 8;

  const readString = () => {
    const length = Number(buffer.readBigUInt64LE(offset));
    offset += 8;
    const value = buffer.toString('utf8', offset, offset + length);
    offset += length;
    return value;
  };

  const skipValue = (type) => {
    if (type === GGUF_STRING) {
      offset += 8 + Number(buffer.readBigUInt64LE(offset));
    } else if (type === GGUF_ARRAY) {
      const itemType = buffer.readUInt32LE(offset);
      const count = Number(buffer.readBigUInt64LE(offset + 4));
      offset += 12;
      if (itemType === GGUF_STRING) {
        for (let i = 0; i < count; i += 1) {
          offset += 8 + Number(buffer.readBigUInt64LE(offset));
        }
      } else {
        offset += count * (GGUF_TYPE_SIZES[itemType] || 0);
      }
    } else {
      offset += GGUF_TYPE_SIZES[type] || 0;
    }
  };

  let architecture = null;
  let expertCount = 0;
  let expertUsedCount = 0;

  try {
    const maxKv = Math.min(kvCount, 20000);
    for (let i = 0; i < maxKv; i += 1) {
      if (offset + 12 > buffer.length) break;
      const key = readString();
      const type = buffer.readUInt32LE(offset);
      offset += 4;

      if (key === 'general.architecture' && type === GGUF_STRING) {
        architecture = readString();
      } else if (key === 'expert_count' || key.endsWith('.expert_count')) {
        const val = readNumericValue(buffer, type, offset);
        if (val !== null) expertCount = Math.max(expertCount, val);
        skipValue(type);
      } else if (key === 'expert_used_count' || key.endsWith('.expert_used_count')) {
        const val = readNumericValue(buffer, type, offset);
        if (val !== null) expertUsedCount = Math.max(expertUsedCount, val);
        skipValue(type);
      } else {
        skipValue(type);
      }

      // Stop early once we have both architecture and expert counts
      if (architecture && expertCount > 0 && expertUsedCount > 0) {
        break;
      }
    }
  } catch (_) {
    // Ran past buffered header bytes (e.g. large vocab table); return whatever was found
  }

  return {
    isGguf: true,
    architecture,
    expertCount,
    expertUsedCount
  };
}

/**
 * Determine whether a model specification represents an MoE architecture.
 * @param {string|object} modelSpec
 * @returns {{ isMoe: boolean, targetBackend: 'strata'|'llama', engineLabel: string, reason: string, metadata: object|null }}
 */
function detectIfMoe(modelSpec) {
  const spec = typeof modelSpec === 'string'
    ? { model: modelSpec, path: modelSpec.endsWith('.gguf') ? modelSpec : null }
    : (modelSpec || {});

  const makeResult = (isMoe, reason, metadata = null) => ({
    isMoe,
    targetBackend: isMoe ? 'strata' : 'llama',
    engineLabel: isMoe ? '[Engine: Strata (MoE Offload)]' : '[Engine: Llama (Dense VRAM)]',
    reason,
    metadata
  });

  if (typeof spec.isMoe === 'boolean') {
    return makeResult(spec.isMoe, 'explicit_override');
  }

  const inlineExpertCount = Number(spec.expertCount ?? spec.expert_count ?? 0);
  const inlineExpertUsed = Number(spec.expertUsedCount ?? spec.expert_used_count ?? 0);
  if (inlineExpertCount > 0 || inlineExpertUsed > 0) {
    return makeResult(true, 'spec_expert_count', { expertCount: inlineExpertCount, expertUsedCount: inlineExpertUsed });
  }

  const inlineArch = typeof spec.architecture === 'string' ? spec.architecture.toLowerCase().trim() : '';
  if (inlineArch && MOE_ARCHITECTURES.has(inlineArch)) {
    return makeResult(true, 'spec_architecture', { architecture: inlineArch });
  }

  // 1. Primary Check: GGUF Binary Header
  const candidatePath = spec.path || spec.filePath || spec.modelPath;
  if (candidatePath) {
    const ggufMeta = readGgufMoeMetadata(candidatePath);
    if (ggufMeta) {
      if (ggufMeta.expertCount > 0 || ggufMeta.expertUsedCount > 0) {
        return makeResult(true, 'gguf_expert_count', ggufMeta);
      }
      if (ggufMeta.architecture && MOE_ARCHITECTURES.has(ggufMeta.architecture.toLowerCase())) {
        return makeResult(true, 'gguf_architecture', ggufMeta);
      }
      // If GGUF header explicitly parsed a dense architecture without expert_count, check name heuristic only as fallback
      if (ggufMeta.architecture) {
        const nameCandidates = [spec.id, spec.name, spec.model, candidatePath].filter(Boolean);
        for (const text of nameCandidates) {
          if (MOE_NAME_REGEX.test(String(text))) {
            return makeResult(true, 'pattern_match', ggufMeta);
          }
        }
        return makeResult(false, 'gguf_dense', ggufMeta);
      }
    }
  }

  // 2. Secondary Check: Model ID / Path Pattern Matching
  const candidates = [spec.id, spec.name, spec.model, candidatePath].filter(Boolean);
  for (const text of candidates) {
    if (MOE_NAME_REGEX.test(String(text))) {
      return makeResult(true, 'pattern_match');
    }
  }

  // 3. Default to Dense (Llama)
  return makeResult(false, 'default_dense');
}

module.exports = {
  MOE_ARCHITECTURES,
  MOE_NAME_REGEX,
  readGgufMoeMetadata,
  detectIfMoe
};
