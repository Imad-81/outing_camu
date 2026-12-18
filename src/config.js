'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WOXSEN_WEEKEND_PASS_ID = '67495470e9277a2c034e1f31';
const DEFAULT_PASS_CODE = 'WEEK_END_PASS';
const DEFAULT_BASE_URL = 'https://student.camu.in';

/**
 * Parse a .env file into process.env without overwriting already-set keys.
 * Uses Node's built-in process.loadEnvFile when available, with a fallback parser.
 */
function loadEnvFile(filePath = path.resolve(__dirname, '..', '.env')) {
  if (!filePath || !fs.existsSync(filePath)) {
    return false;
  }

  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(filePath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return false;
      }
      // Fall through to manual parser if built-in parser hits an edge case.
    }
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    const [, key, rawVal] = match;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;

    let value = rawVal.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.indexOf(' #');
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    process.env[key] = value;
  }
  return true;
}

function cleanString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function parseIntOrDefault(value, fallback) {
  const cleaned = cleanString(value);
  if (!cleaned) return fallback;
  const parsed = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer configuration value: "${value}"`);
  }
  return parsed;
}

function readCredentialPair(emailRaw, passwordRaw) {
  const email = cleanString(emailRaw);
  const password = cleanString(passwordRaw);
  if (!email && !password) return null;
  if (!email || !password) {
    throw new Error('Both email and password must be provided when configuring a Camu account');
  }
  return { email, password };
}

/**
 * Load normalized configuration from environment variables (and .env when using process.env).
 */
function loadConfig(env = process.env, { envPath } = {}) {
  if (env === process.env && envPath !== null) {
    loadEnvFile(envPath || path.resolve(__dirname, '..', '.env'));
  } else if (typeof envPath === 'string' && envPath) {
    loadEnvFile(envPath);
  }

  const baseUrlRaw = cleanString(env.CAMU_BASE_URL) || DEFAULT_BASE_URL;
  const baseUrl = baseUrlRaw.replace(/\/+$/, '');

  const parent =
    readCredentialPair(env.CAMU_PARENT_EMAIL, env.CAMU_PARENT_PASSWORD) ||
    readCredentialPair(env.CAMU_EMAIL, env.CAMU_PASSWORD);

  return {
    baseUrl,
    parent,
    studentId: cleanString(env.CAMU_STUDENT_ID) || null,
    studentName: cleanString(env.CAMU_STUDENT_NAME) || '',
    passTypeId: cleanString(env.CAMU_PASS_TYPE_ID) || null,
    passCode: cleanString(env.CAMU_PASS_CODE) || 'WEEK_END_PASS',
    fromTime: cleanString(env.CAMU_FROM_TIME) || '06:00',
    toTime: cleanString(env.CAMU_TO_TIME) || '21:00',
    reason: cleanString(env.CAMU_REASON) || 'Outing',
    timezoneOffset: parseIntOrDefault(env.CAMU_TIMEZONE_OFFSET, 330),
    defaultStartDay: (cleanString(env.CAMU_DEFAULT_START_DAY) || 'monday').toLowerCase(),
    defaultEndDay: (cleanString(env.CAMU_DEFAULT_END_DAY) || 'sunday').toLowerCase(),
    requestDelayMs: parseIntOrDefault(env.CAMU_REQUEST_DELAY_MS, 250),
    timeoutMs: parseIntOrDefault(env.CAMU_TIMEOUT_MS, 30000),
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_PASS_CODE,
  WOXSEN_WEEKEND_PASS_ID,
  loadConfig,
  loadEnvFile,
};
