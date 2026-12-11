/**
 * chat.js — Cloudflare Pages Function: POST /api/chat
 *
 * Pipeline:
 *   1. CORS preflight
 *   2. Parse & validate request body
 *   3. Rate limit check (Upstash, 10 req/min per IP)
 *   4. Exact cache check (Upstash Redis, 24h TTL)
 *   5. Multi-query expansion → generate 10 sub-questions (Groq, non-streaming)
 *   6. Embed all 11 queries in parallel (Workers AI, bge-base-en-v1.5, 768 dims)
 *   7. Query Pinecone for each embedding in parallel, deduplicate top-10 chunks
 *   8. Build messages with system prompt + merged context + history
 *   9. Stream Groq response → SSE to client
 *  10. Cache full response async (non-blocking)
 */

import { embedText }        from './lib/embed.js';
import { streamGroq, extractGroqContent, expandToSubQueries } from './lib/llm.js';
import { queryPinecone }    from './lib/pinecone.js';
import { classifyEvidence, evidenceNote, topScoreOf } from './lib/retrieval-guard.js';
import { checkRateLimit, getExactCache, setExactCache, isCacheable } from './lib/cache.js';
import { buildSystemPrompt, formatContext, PROMPT_VERSION } from './lib/system-prompt.js';
import {
  ALLOWED_ORIGINS,
  PRIMARY_ORIGIN,
  MAX_MESSAGE_LENGTH,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_MESSAGE_LENGTH,
  MAX_BODY_BYTES,
  VECTOR_SEARCH_TOP_K,
} from './lib/config.js';
import { RequestLogger, generateRequestId, Timer, calculateCost, estimateTokens } from './lib/structured-logger.js';
import { detectHallucination, detectRefusal } from './lib/quality-detectors.js';

function getAllowedOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  return ALLOWED_ORIGINS.includes(origin) ? origin : PRIMARY_ORIGIN;
}

// Security headers applied to every response
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options':        'DENY',
  'Referrer-Policy':        'strict-origin-when-cross-origin',
};

function corsHeaders(request) {
  return {
    'Access-Control-Allow-Origin':  getAllowedOrigin(request),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary':                         'Origin',
  };
}

function apiResponse(request, body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { ...corsHeaders(request), ...SECURITY_HEADERS, ...extraHeaders },
  });
}

// Only roles from the client we trust in the conversation history
const VALID_ROLES = new Set(['user', 'assistant']);

// Monitoring & observability flag (enable structured logging)
const STRUCTURED_LOGGING_ENABLED = true;

// Cold start detection: track when container was initialized  
const CONTAINER_INIT_TIME = Date.now();
let FIRST_REQUEST = true;

// Strip HTML tags from user input to prevent prompt injection via markup
function sanitizeInput(text) {
  return text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

// ─── OPTIONS preflight ────────────────────────────────────────────────────────
export async function onRequestOptions({ request }) {
  return new Response(null, {
    status: 204,
    headers: { ...corsHeaders(request), ...SECURITY_HEADERS },
  });
}

// ─── POST /api/chat ───────────────────────────────────────────────────────────
export async function onRequestPost({ request, env, waitUntil }) {
  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 1 MONITORING: Initialize request logger & detect cold start
  // ═══════════════════════════════════════════════════════════════════════════
  const requestId = generateRequestId();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const logger = STRUCTURED_LOGGING_ENABLED ? new RequestLogger(requestId, ip) : null;

  // D1: Detect cold start
  const now = Date.now();
  const isColdStart = FIRST_REQUEST;
  const coldStartDuration = now - CONTAINER_INIT_TIME;
  if (FIRST_REQUEST) FIRST_REQUEST = false;
  if (logger) logger.setColdStart(isColdStart, coldStartDuration);

  // 1. Parse body. Refuse a large one before reading it, and again after, for a client
  // that sends no Content-Length.
  const tooLarge = () => apiResponse(request, JSON.stringify({ error: 'Request too large' }), 413, {
    'Content-Type': 'application/json',
  });
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return tooLarge();
  let raw = '';
  try { raw = await request.text(); } catch { /* an unreadable body is an invalid one, below */ }
  if (raw.length > MAX_BODY_BYTES) return tooLarge();

  let message, history, lang;
  try {
    const body = JSON.parse(raw);
    message = sanitizeInput((body.message || '').trim());
    lang    = body.lang === 'de' ? 'de' : 'en';   // whitelist; default 'en'

    // Deep-validate history: only allow user/assistant roles with string content
    history = Array.isArray(body.history)
      ? body.history
          .filter(m =>
            m && typeof m === 'object' &&
            VALID_ROLES.has(m.role) &&
            typeof m.content === 'string' &&
            m.content.length > 0 &&
            m.content.length <= MAX_HISTORY_MESSAGE_LENGTH
          )
          .slice(-MAX_HISTORY_MESSAGES)
      : [];
  } catch {
    return apiResponse(request, JSON.stringify({ error: 'Invalid JSON body' }), 400, {
      'Content-Type': 'application/json',
    });
  }

  // Set question in logger for logging
  if (logger) logger.setQuestion(message, lang);

  // 2. Validate message
  if (!message) {
    return apiResponse(request, JSON.stringify({ error: 'Message is required' }), 400, {
      'Content-Type': 'application/json',
    });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return apiResponse(request, JSON.stringify({ error: `Message too long (max ${MAX_MESSAGE_LENGTH} chars)` }), 400, {
      'Content-Type': 'application/json',
    });
  }

  // 3. Rate limit
  const { success, remaining } = await checkRateLimit(env, ip);
  if (!success) {
    return apiResponse(
      request,
      JSON.stringify({ error: 'Too many requests. Please wait a moment before asking again.' }),
      429,
      { 'Content-Type': 'application/json', 'Retry-After': '60' }
    );
  }

  // 4. Exact cache check — key includes lang so EN/DE responses don't collide
  // M2: Cache hit/miss tracking
  // Versioned by the prompt and facts it was answered from: without it, a
  // corrected answer stayed hidden behind the cached wrong one for a day.
  const cacheKey = `${PROMPT_VERSION}:${lang === 'de' ? `de:${message}` : message}`;
  const cacheable = isCacheable(history);
  const cached = cacheable ? await getExactCache(env, cacheKey) : null;
  if (cached) {
    if (logger) {
      logger.setCache(cacheKey, true);
      logger.setStatus('success');
      logger.log();
    }

    const encoder = new TextEncoder();
    const stream  = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content: cached })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    return new Response(stream, {
      headers: {
        ...corsHeaders(request),
        ...SECURITY_HEADERS,
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Cache':       'HIT',
        'X-Remaining':   String(remaining),
        'X-Request-ID':  requestId,
      },
    });
  }

  if (logger) logger.setCache(cacheKey, false);

  // 5. Multi-query expansion: generate 10 sub-questions from the original question.
  // M3: Latency tracking for query expansion
  const expansionTimer = new Timer('query-expansion');
  let allQueries = [message];
  let subQueriesCount = 0;
  try {
    const subQueries = await expandToSubQueries(env, message);
    if (subQueries.length > 0) {
      allQueries = [message, ...subQueries];
      subQueriesCount = subQueries.length;
    }
  } catch (err) {
    console.error('Sub-query expansion failed, using original query:', err.message);
  }
  const expansionMs = expansionTimer.end().durationMs;
  if (logger) {
    logger.setLatency('query-expansion', expansionMs);
    logger.setRetrieval({ subQueriesGenerated: subQueriesCount });
  }

  // 6. Embed all queries in parallel
  // M3: Latency tracking for embedding
  const embeddingTimer = new Timer('embedding');
  const embeddings = await Promise.all(
    allQueries.map(q =>
      embedText(env, q).catch(err => {
        console.error(`Embedding failed for query "${q.slice(0, 40)}":`, err.message);
        return null;
      })
    )
  );
  const embeddingMs = embeddingTimer.end().durationMs;
  if (logger) logger.setLatency('embedding', embeddingMs);

  // 7. Query Pinecone for each embedding in parallel, then deduplicate by source+text
  // M3: Latency tracking for search
  const searchTimer = new Timer('search');
  let chunks = [];
  let evidence = { zone: 'unknown', topScore: null };
  try {
    // Index 0 is the visitor's own question. A null result means that query failed, which
    // keeps the evidence guard off, unlike an empty result, which means nothing scored.
    const raw = await Promise.all(
      embeddings.map(emb => emb
        ? queryPinecone(env, emb, VECTOR_SEARCH_TOP_K).catch(() => null)
        : Promise.resolve(null))
    );
    evidence = classifyEvidence(topScoreOf(raw[0]));
    const allResults = raw.map(r => r || []);

    // Deduplicate chunks — keep highest score per unique text
    const seen = new Map();
    for (const results of allResults) {
      for (const chunk of results) {
        const key = chunk.source + '::' + chunk.text.slice(0, 80);
        if (!seen.has(key) || seen.get(key).score < chunk.score) {
          seen.set(key, chunk);
        }
      }
    }
    // Sort by score descending, cap at top 10 most relevant chunks
    chunks = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 10);
  } catch (err) {
    console.error('Pinecone multi-query failed:', err.message);
  }
  const searchMs = searchTimer.end().durationMs;
  if (logger) logger.setRetrieval({
    chunksRetrieved: chunks.length, vectorSearchDurationMs: searchMs,
    evidenceZone: evidence.zone, topScore: evidence.topScore,
  });

  // 8. Build messages array
  const context   = formatContext(chunks);
  const systemMsg = buildSystemPrompt(context, lang, evidenceNote(evidence.zone));
  const messages  = [
    { role: 'system',    content: systemMsg },
    ...history,
    { role: 'user',      content: message   },
  ];

  // 9. Stream Groq response via SSE
  let groqResponse;
  try {
    groqResponse = await streamGroq(env, messages);
  } catch (err) {
    console.error('Groq streaming failed:', err.message);
    if (logger) {
      logger.setStatus('error', `Groq API error: ${err.message}`);
      logger.log();
    }
    return apiResponse(
      request,
      JSON.stringify({ error: 'AI service unavailable. Please try again shortly.' }),
      503,
      { 'Content-Type': 'application/json', 'X-Request-ID': requestId }
    );
  }

  const encoder    = new TextEncoder();
  const fullChunks = [];
  const generationTimer = new Timer('generation');

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  // waitUntil keeps the worker alive after the response ends. Without it the logging
  // and the cache write below could be cut off, which left the cache empty.
  const streamWork = (async () => {
    try {
      const reader  = groqResponse.body.getReader();
      const decoder = new TextDecoder();
      let   buffer  = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const content = extractGroqContent(line.trim());
          if (content === null)     continue;
          if (content === '[DONE]') {
            await writer.write(encoder.encode('data: [DONE]\n\n'));
            break;
          }
          fullChunks.push(content);
          await writer.write(encoder.encode(`data: ${JSON.stringify({ content })}\n\n`));
        }
      }

      if (buffer.trim()) {
        const content = extractGroqContent(buffer.trim());
        if (content && content !== '[DONE]') {
          fullChunks.push(content);
          await writer.write(encoder.encode(`data: ${JSON.stringify({ content })}\n\n`));
        }
      }

      await writer.write(encoder.encode('data: [DONE]\n\n'));

    } catch (err) {
      console.error('Stream processing error:', err.message);
      await writer.write(encoder.encode(`data: ${JSON.stringify({ error: 'Stream interrupted' })}\n\n`));
      await writer.write(encoder.encode('data: [DONE]\n\n'));
    } finally {
      await writer.close();
    }

    // ═════════════════════════════════════════════════════════════════════════
    // PHASE 1 MONITORING: Process and log full response
    // ═════════════════════════════════════════════════════════════════════════
    const generationMs = generationTimer.end().durationMs;
    if (logger) logger.setLatency('generation', generationMs);

    if (fullChunks.length > 0) {
      const fullResponse = fullChunks.join('');

      // M4: Hallucination detection
      // M5: Refusal detection
      if (logger) {
        const hallucResult = detectHallucination(fullResponse, context);
        const refusalResult = detectRefusal(fullResponse);
        
        logger.setHallucination(hallucResult.detected, hallucResult.confidence);
        logger.setRefusal(refusalResult.detected, refusalResult.confidence);
        logger.setStatus('success');
        logger.log();
      }

      // 10. Cache the full response async (non-blocking)
      if (cacheable) setExactCache(env, cacheKey, fullResponse).catch(() => {});
    }
  })();
  if (typeof waitUntil === 'function') waitUntil(streamWork);

  return new Response(readable, {
    headers: {
      ...corsHeaders(request),
      ...SECURITY_HEADERS,
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Cache':       'MISS',
      'X-Remaining':   String(remaining),
      'X-Request-ID':  requestId,
    },
  });
}
