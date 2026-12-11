import { StageErrorInfo } from './types';

export interface ClassifiedError {
    message: string;
    code?: string;
    retryable: boolean;
}

const RETRYABLE_CODES = new Set<string>(['429', '500', '502', '503', '504', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const NON_RETRYABLE_CODES = new Set<string>(['400', '401', '403', '404', '422']);

const RETRYABLE_PATTERNS = [
    'rate limit',
    'resource_exhausted',
    'quota',
    'overloaded',
    'unavailable',
    'internal error',
    'timeout',
    'timed out',
    'etimedout',
    'econnreset',
    'econnrefused',
    'socket hang up',
    'fetch failed',
    'network',
    'temporarily',
    'try again',
    'http 429',
    'http 500',
    'http 502',
    'http 503',
    'http 504',
];

const NON_RETRYABLE_PATTERNS = [
    'is required',
    'not configured',
    'missing required',
    'unauthorized',
    'forbidden',
    'invalid_grant',
    'invalid credentials',
    'authentication',
    'out of range',
    'invalid short_index',
    'hook scene must',
    'invalid json',
    'unexpected token',
    'validation',
    'cloudinaryvideosizelimiterror',
];

export function classifyPipelineError(error: unknown, attempt = 1): StageErrorInfo {
    const errObj = (typeof error === 'object' && error !== null ? error : {}) as Record<string, any>;
    const nested = errObj.error || errObj.response?.error || errObj.cause?.error || {};
    const rawCode = nested.code ?? nested.status ?? errObj.status ?? errObj.statusCode ?? errObj.code ?? errObj.cause?.code;
    const code = rawCode !== undefined && rawCode !== null ? String(rawCode).toUpperCase() : undefined;

    const message =
        (error instanceof Error ? error.message : undefined) ||
        (typeof errObj.message === 'string' ? errObj.message : undefined) ||
        String(error || 'Unknown pipeline error');

    const lower = `${message} ${errObj.cause?.message || ''}`.toLowerCase();

    // Non-retryable patterns take precedence over vague substrings (e.g. "YouTube quota" vs "rate limit").
    if (code && NON_RETRYABLE_CODES.has(code)) {
        return { message, code, retryable: false, attempt };
    }
    if (NON_RETRYABLE_PATTERNS.some(p => lower.includes(p))) {
        return { message, code, retryable: false, attempt };
    }
    if (code && RETRYABLE_CODES.has(code)) {
        return { message, code, retryable: true, attempt };
    }
    if (RETRYABLE_PATTERNS.some(p => lower.includes(p))) {
        return { message, code, retryable: true, attempt };
    }

    return { message, code, retryable: false, attempt };
}

export function formatStageError(error: unknown, attempt = 1): StageErrorInfo {
    return classifyPipelineError(error, attempt);
}
