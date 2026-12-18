'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { CamuAuthError, CamuClient, CamuError } = require('./camu-client');
const { DEFAULT_PASS_CODE } = require('./config');
const { compareTimes, formatCampusWallClockZ, validateTimeHHMM } = require('./dates');

const TERMINAL_PASS_STATUSES = new Set(['APPRVD', 'REJ', 'CNCL', 'EXP', 'CMPT']);
const DECIDED_PARENT_RE = /^(appr|approve|approved|apprvd|rej|reject|rejected|cncl|cancel|cancelled|y|yes)$/i;

/**
 * Determine whether a gate pass is still awaiting parent approval.
 */
function isPendingParentApproval(pass) {
  if (!pass || typeof pass !== 'object') return false;

  const status = String(pass.status || '').trim().toUpperCase();
  if (TERMINAL_PASS_STATUSES.has(status)) {
    return false;
  }

  const prntAp = pass.prntAp;
  if (prntAp === true) return false;
  if (typeof prntAp === 'string' && DECIDED_PARENT_RE.test(prntAp.trim())) {
    return false;
  }
  if (prntAp && typeof prntAp === 'object') {
    const nested = String(prntAp.status ?? prntAp.stus ?? prntAp.action ?? '').trim();
    if (DECIDED_PARENT_RE.test(nested)) {
      return false;
    }
  }

  return true;
}

function sortPassesNewestFirst(passes) {
  return [...passes].sort((a, b) => {
    const fa = String(a?.frdt || '');
    const fb = String(b?.frdt || '');
    if (fa > fb) return -1;
    if (fa < fb) return 1;
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });
}

class OutingService {
  constructor({ config, clientFactory } = {}) {
    if (!config) {
      throw new Error('OutingService requires a config object');
    }
    this.config = config;
    this.clientFactory =
      clientFactory ||
      (() => new CamuClient({ baseUrl: this.config.baseUrl, timeoutMs: this.config.timeoutMs }));
  }

  _newClient() {
    return this.clientFactory();
  }

  _sessionOpts() {
    return {
      preferredStudentId: this.config.studentId,
      fallbackStudentName: this.config.studentName,
    };
  }

  async _pause() {
    if (this.config.requestDelayMs > 0) {
      await delay(this.config.requestDelayMs);
    }
  }

  _requireStudentContext(session) {
    const student = session?.student;
    if (!student?.stuId) {
      throw new CamuError('No linked student profile found in Camu login response', {
        code: 'NO_STUDENT_LINKED',
      });
    }
    const inId = student.inId || session.inId;
    if (!inId) {
      throw new CamuError('Missing institution ID (InId) in Camu login response', {
        code: 'MISSING_IN_ID',
      });
    }
    return {
      stuId: student.stuId,
      inId,
      perNm: student.perNm || this.config.studentName || '',
      cmProgId: student.cmProgId || null,
    };
  }

  async _withParentSession(fn) {
    const creds = this.config.parent;
    if (!creds) {
      throw new CamuAuthError(
        'Missing parent Camu credentials. Set CAMU_PARENT_EMAIL and CAMU_PARENT_PASSWORD (or CAMU_EMAIL and CAMU_PASSWORD) in .env',
        { code: 'MISSING_CREDENTIALS' },
      );
    }

    const client = this._newClient();
    try {
      await client.login(creds.email, creds.password, this._sessionOpts());
      if (client.session?.type !== 'parent') {
        throw new CamuAuthError(
          `Configured account logged in as "${client.session?.type || 'unknown'}", not "parent". Parent email is required to apply and approve outings.`,
          { code: 'NOT_PARENT_ACCOUNT' },
        );
      }
      return await fn(client);
    } finally {
      await client.logout();
    }
  }

  async resolvePassTypeId(client, student, existingPasses = null, explicitPassType = null) {
    let gTypes = [];
    try {
      const fetched = await client.fetchGatePassTypes({
        inId: student.inId,
        stuId: student.stuId,
      });
      if (Array.isArray(fetched)) {
        gTypes = fetched;
      }
    } catch {
      gTypes = [];
    }

    const visibleTypes = gTypes.filter((g) => !g?.isStuNVsb);
    const explicit = explicitPassType || this.config.passTypeId;
    if (explicit) {
      const matched = gTypes.find((g) => g?._id && String(g._id) === String(explicit) && g?.passCd);
      if (matched) {
        return { passTypeId: String(matched.passCd), source: 'configured-mapped' };
      }
      return { passTypeId: String(explicit), source: 'configured' };
    }

    if (visibleTypes.length > 0) {
      const preferred =
        visibleTypes.find((g) => g?.passCd === this.config.passCode) ||
        visibleTypes.find((g) => g?.passCd);
      if (preferred?.passCd) {
        return { passTypeId: String(preferred.passCd), source: 'api' };
      }
    }

    const passes = Array.isArray(existingPasses)
      ? existingPasses
      : await client.listGatePasses(student.stuId).catch(() => []);
    const sorted = sortPassesNewestFirst(passes);
    const matchingHistory =
      sorted.find((p) => p?.passTyCode === this.config.passCode) ||
      sorted.find((p) => p?.passTyCode);
    if (matchingHistory?.passTyCode) {
      return { passTypeId: String(matchingHistory.passTyCode), source: 'history' };
    }

    return { passTypeId: this.config.passCode || DEFAULT_PASS_CODE, source: 'default' };
  }

  async whoami() {
    return this._withParentSession(async (client) => {
      const valid = await client.validateSession();
      return {
        ok: true,
        mode: 'parent',
        accounts: [
          {
            role: 'parent',
            sessionValid: valid,
            ...client.session,
          },
        ],
      };
    });
  }

  async list({ pendingOnly = false, limit = null } = {}) {
    return this._withParentSession(async (client) => {
      const student = this._requireStudentContext(client.session);
      const rawPasses = await client.listGatePasses(student.stuId);
      let passes = sortPassesNewestFirst(rawPasses).map((pass) => ({
        ...pass,
        pendingParentApproval: isPendingParentApproval(pass),
      }));

      if (pendingOnly) {
        passes = passes.filter((p) => p.pendingParentApproval);
      }
      if (Number.isInteger(limit) && limit > 0) {
        passes = passes.slice(0, limit);
      }

      return {
        ok: true,
        mode: 'parent',
        student,
        total: passes.length,
        passes,
      };
    });
  }

  _validateApplyParams({ dates, fromTime, toTime, reason }) {
    if (!Array.isArray(dates) || dates.length === 0) {
      throw new CamuError('No target dates to apply for', { code: 'NO_TARGET_DATES' });
    }
    const cleanFrom = validateTimeHHMM(fromTime || this.config.fromTime);
    const cleanTo = validateTimeHHMM(toTime || this.config.toTime);
    if (compareTimes(cleanFrom, cleanTo) >= 0) {
      throw new CamuError(`From time (${cleanFrom}) must be earlier than to time (${cleanTo})`, {
        code: 'INVALID_TIME_RANGE',
      });
    }
    const cleanReason = String(reason ?? this.config.reason).trim();
    if (!cleanReason) {
      throw new CamuError('Outing reason cannot be empty', { code: 'EMPTY_REASON' });
    }
    return { cleanFrom, cleanTo, cleanReason };
  }

  async _applyWithClient(client, { dates, fromTime, toTime, reason, passTypeId }) {
    const student = this._requireStudentContext(client.session);
    const existingPasses = await client.listGatePasses(student.stuId).catch(() => []);
    const resolved = await this.resolvePassTypeId(client, student, existingPasses, passTypeId);

    const items = [];
    for (let i = 0; i < dates.length; i++) {
      if (i > 0) await this._pause();
      const result = await client.applyGatePass({
        stuId: student.stuId,
        perNm: student.perNm,
        inId: student.inId,
        loggedInId: client.session.loginId,
        accountType: client.session.type,
        passTy: resolved.passTypeId,
        date: dates[i],
        fromTime,
        toTime,
        reason,
        timezoneOffset: this.config.timezoneOffset,
      });
      items.push(result);
    }

    const summary = {
      created: items.filter((r) => r.outcome === 'created').length,
      duplicate: items.filter((r) => r.outcome === 'duplicate').length,
      failed: items.filter((r) => r.outcome === 'failed').length,
    };

    return {
      dryRun: false,
      student,
      passTypeId: resolved.passTypeId,
      passTypeSource: resolved.source,
      items,
      summary,
      ok: summary.failed === 0,
    };
  }

  async apply({ dates, fromTime, toTime, reason, passTypeId, dryRun = false } = {}) {
    const { cleanFrom, cleanTo, cleanReason } = this._validateApplyParams({
      dates,
      fromTime,
      toTime,
      reason,
    });

    if (dryRun) {
      const previewPassTy = passTypeId || this.config.passTypeId || this.config.passCode || DEFAULT_PASS_CODE;
      return {
        dryRun: true,
        ok: true,
        mode: 'parent',
        passTypeId: previewPassTy,
        passTypeSource: passTypeId || this.config.passTypeId ? 'configured' : 'default',
        items: dates.map((date) => ({
          outcome: 'dry_run',
          date,
          frdt: formatCampusWallClockZ(date, cleanFrom),
          todt: formatCampusWallClockZ(date, cleanTo),
          reason: cleanReason,
          passTy: previewPassTy,
        })),
        summary: { created: 0, duplicate: 0, failed: 0, planned: dates.length },
      };
    }

    return this._withParentSession(async (client) => {
      const result = await this._applyWithClient(client, {
        dates,
        fromTime: cleanFrom,
        toTime: cleanTo,
        reason: cleanReason,
        passTypeId,
      });
      return { mode: 'parent', ...result };
    });
  }

  async _approveWithClient(client, { dates = null, passIds = null, action = 'Approve' } = {}) {
    if (action !== 'Approve' && action !== 'Reject') {
      throw new CamuError(`Invalid action "${action}". Must be "Approve" or "Reject"`);
    }

    const student = this._requireStudentContext(client.session);
    const allPasses = sortPassesNewestFirst(await client.listGatePasses(student.stuId));
    const items = [];

    if (Array.isArray(passIds) && passIds.length > 0) {
      const byId = new Map(allPasses.map((p) => [p.id, p]));
      for (let i = 0; i < passIds.length; i++) {
        const passId = String(passIds[i]);
        const pass = byId.get(passId);
        if (!pass) {
          items.push({
            outcome: 'failed',
            code: 'PASS_NOT_FOUND',
            passId,
            date: null,
            message: `Gate pass "${passId}" was not found`,
          });
          continue;
        }
        if (i > 0) await this._pause();
        const res = await client.changeGatePassStatus({
          passId: pass.id,
          action,
          stuId: student.stuId,
          parentLoginId: client.session.loginId,
        });
        items.push({ ...res, date: pass.date });
      }
    } else {
      const dateSet = Array.isArray(dates) && dates.length > 0 ? new Set(dates) : null;
      const targets = allPasses.filter(
        (p) => isPendingParentApproval(p) && (!dateSet || (p.date && dateSet.has(p.date))),
      );

      for (let i = 0; i < targets.length; i++) {
        const pass = targets[i];
        if (i > 0) await this._pause();
        const res = await client.changeGatePassStatus({
          passId: pass.id,
          action,
          stuId: student.stuId,
          parentLoginId: client.session.loginId,
        });
        items.push({ ...res, date: pass.date });
      }
    }

    const summary = {
      updated: items.filter((r) => r.outcome === 'approved' || r.outcome === 'rejected').length,
      already_set: items.filter((r) => r.outcome === 'already_set').length,
      failed: items.filter((r) => r.outcome === 'failed').length,
    };

    return {
      dryRun: false,
      action,
      student,
      items,
      summary,
      ok: summary.failed === 0,
    };
  }

  async approve({ dates = null, passIds = null, action = 'Approve', dryRun = false } = {}) {
    if (action !== 'Approve' && action !== 'Reject') {
      throw new CamuError(`Invalid action "${action}". Must be "Approve" or "Reject"`);
    }

    if (dryRun) {
      return {
        dryRun: true,
        ok: true,
        mode: 'parent',
        action,
        scope: {
          passIds: passIds && passIds.length > 0 ? passIds : null,
          dates: dates && dates.length > 0 ? dates : null,
        },
        items: [],
        summary: { updated: 0, already_set: 0, failed: 0 },
      };
    }

    return this._withParentSession(async (client) => {
      const result = await this._approveWithClient(client, { dates, passIds, action });
      return { mode: 'parent', ...result };
    });
  }

  async run({ dates, fromTime, toTime, reason, passTypeId, dryRun = false } = {}) {
    const { cleanFrom, cleanTo, cleanReason } = this._validateApplyParams({
      dates,
      fromTime,
      toTime,
      reason,
    });

    if (dryRun) {
      const previewPassTy = passTypeId || this.config.passTypeId || this.config.passCode || DEFAULT_PASS_CODE;
      return {
        dryRun: true,
        ok: true,
        mode: 'parent',
        apply: {
          dryRun: true,
          passTypeId: previewPassTy,
          passTypeSource: passTypeId || this.config.passTypeId ? 'configured' : 'default',
          items: dates.map((date) => ({
            outcome: 'dry_run',
            date,
            frdt: formatCampusWallClockZ(date, cleanFrom),
            todt: formatCampusWallClockZ(date, cleanTo),
            reason: cleanReason,
            passTy: previewPassTy,
          })),
          summary: { created: 0, duplicate: 0, failed: 0, planned: dates.length },
        },
        approve: {
          dryRun: true,
          action: 'Approve',
          scope: { dates, passIds: null },
          items: [],
          summary: { updated: 0, already_set: 0, failed: 0 },
        },
      };
    }

    return this._withParentSession(async (client) => {
      const applyResult = await this._applyWithClient(client, {
        dates,
        fromTime: cleanFrom,
        toTime: cleanTo,
        reason: cleanReason,
        passTypeId,
      });

      const approveResult = await this._approveWithClient(client, {
        dates,
        action: 'Approve',
      });

      return {
        dryRun: false,
        mode: 'parent',
        ok: applyResult.ok && approveResult.ok,
        apply: applyResult,
        approve: approveResult,
      };
    });
  }

  async cancel({ passIds = null, dates = null, dryRun = false } = {}) {
    const hasIds = Array.isArray(passIds) && passIds.length > 0;
    const hasDates = Array.isArray(dates) && dates.length > 0;
    if (!hasIds && !hasDates) {
      throw new CamuError('Provide --id or date(s) to cancel gate pass(es)', {
        code: 'CANCEL_TARGET_REQUIRED',
      });
    }

    if (dryRun) {
      return {
        dryRun: true,
        ok: true,
        mode: 'parent',
        scope: {
          passIds: hasIds ? passIds : null,
          dates: hasDates ? dates : null,
        },
        items: [],
        summary: { cancelled: 0, failed: 0 },
      };
    }

    return this._withParentSession(async (client) => {
      const student = this._requireStudentContext(client.session);
      const allPasses = sortPassesNewestFirst(await client.listGatePasses(student.stuId));
      const items = [];

      let targets = [];
      if (hasIds) {
        const byId = new Map(allPasses.map((p) => [p.id, p]));
        for (const id of passIds) {
          const found = byId.get(String(id));
          if (!found) {
            items.push({
              outcome: 'failed',
              passId: String(id),
              refId: null,
              date: null,
              code: 'PASS_NOT_FOUND',
              message: `Gate pass "${id}" was not found`,
            });
          } else {
            targets.push(found);
          }
        }
      } else {
        const dateSet = new Set(dates);
        targets = allPasses.filter(
          (p) =>
            p.date &&
            dateSet.has(p.date) &&
            !['CNCL', 'EXP', 'CMPT'].includes(String(p.status || '').toUpperCase()),
        );
      }

      for (let i = 0; i < targets.length; i++) {
        const pass = targets[i];
        if (i > 0) await this._pause();
        const res = await client.cancelGatePass({
          passId: pass.id,
        });
        items.push({ ...res, date: pass.date });
      }

      const summary = {
        cancelled: items.filter((r) => r.outcome === 'cancelled').length,
        failed: items.filter((r) => r.outcome === 'failed').length,
      };

      return {
        dryRun: false,
        mode: 'parent',
        student,
        items,
        summary,
        ok: summary.failed === 0,
      };
    });
  }
}

module.exports = {
  OutingService,
  isPendingParentApproval,
  sortPassesNewestFirst,
};
