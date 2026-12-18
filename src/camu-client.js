'use strict';

const { formatCampusWallClockZ } = require('./dates');

class CamuError extends Error {
  constructor(message, { code = null, status = null, details = null } = {}) {
    super(message);
    this.name = 'CamuError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

class CamuAuthError extends CamuError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = 'CamuAuthError';
  }
}

class CamuSessionExpiredError extends CamuError {
  constructor(message = 'Camu session expired (HTTP 401)', opts = {}) {
    super(message, { code: 'SESSION_EXPIRED', status: 401, ...opts });
    this.name = 'CamuSessionExpiredError';
  }
}

const GATEPASS_ERROR_MESSAGES = {
  ONLY_GATEPASS_CRTD: 'Gate pass created',
  DUP_GATEPASS_EXISTS: 'Gate pass already exists for this date/time',
  WRONG_TIME_RANGE: 'Time range is invalid for this gate pass type',
  NOT_WITHIN_TIME: 'Selected time is outside the allowed gate pass window',
  DAY_IS_HOLIDAY: 'Selected date is marked as a holiday',
  STUD_HLD_IN_CLR: 'Student hold/clearance restriction prevents gate pass creation',
  LV_NEEDED: 'Regular leave is required instead of a standalone gate pass',
  LEAVE_MISSING_ON_WORKING_DAY: 'Leave application is required on a working day before applying a gate pass',
  CONFIG_DAYS_CROSSED: 'Gate pass application window (configured days limit) has been crossed',
  PASSTY_NOT_FOUND: 'Gate pass type code was not found',
};

const APPROVAL_ERROR_MESSAGES = {
  STATUS_UPDTD_SUCC: 'Gate pass status updated',
  DUPLICATE_STATUS: 'Gate pass status was already set',
  TYPENOT_FOUND: 'Gate pass type not found',
  DAYSCHOLAR_STUDENT: 'Day-scholar students cannot be approved for hostel gate passes',
};

function extractErrors(body) {
  if (!body || typeof body !== 'object') return [];
  const raw = body?.output?.errors ?? body?.error?.errors ?? body?.errors ?? [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return [raw];
  return [];
}

function extractErrorCode(body) {
  if (!body || typeof body !== 'object') return null;
  if (body?.output?.data?.code) return body.output.data.code;
  if (body?.error?.errors?.code) return body.error.errors.code;
  if (Array.isArray(body?.error?.errors) && body.error.errors[0]?.code) {
    return body.error.errors[0].code;
  }
  if (Array.isArray(body?.output?.errors) && body.output.errors[0]?.code) {
    return body.output.errors[0].code;
  }
  if (Array.isArray(body?.errors) && body.errors[0]?.code) {
    return body.errors[0].code;
  }
  if (body?.errors?.code) return body.errors.code;
  return null;
}

function extractErrorMessage(body) {
  const errors = extractErrors(body);
  for (const err of errors) {
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      const msg = err.msg || err.message || err.error || err.description;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
  }
  if (typeof body?.output?.data?.msg === 'string' && body.output.data.msg.trim()) {
    return body.output.data.msg.trim();
  }
  if (typeof body?.message === 'string' && body.message.trim()) {
    return body.message.trim();
  }
  return null;
}

function joinName(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const combined = [obj.FNa, obj.LNa]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ')
    .trim();
  if (combined) return combined;
  for (const key of ['StuNm', 'Name', 'name', 'PerNm', 'FullName']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return '';
}

/**
 * Strip sensitive PII from login payload and retain only IDs/names needed for gate passes.
 */
function extractMinimalSession(data, { preferredStudentId = null, fallbackStudentName = '' } = {}) {
  const loginDetails = data?.logindetails || {};
  const type = String(loginDetails.Type || '').trim().toLowerCase();
  const loginDisplayName = joinName(loginDetails);

  const studentMap = new Map();

  const upsertStudent = (raw, { isProgression = false } = {}) => {
    if (!raw || typeof raw !== 'object') return;
    const stuId = raw.StuID || raw.StudID || raw.studId || (!isProgression ? raw._id : null) || null;
    if (!stuId) return;

    const existing = studentMap.get(stuId) || {
      stuId: String(stuId),
      inId: null,
      perNm: '',
      cmProgId: null,
    };

    const inId = raw.InId || existing.inId || loginDetails.InId || null;
    const cmProgId = raw.CmProgID || (isProgression ? raw._id : null) || existing.cmProgId || null;
    const rawName = joinName(raw);
    const perNm = existing.perNm || rawName;

    studentMap.set(String(stuId), {
      stuId: String(stuId),
      inId: inId ? String(inId) : null,
      perNm,
      cmProgId: cmProgId ? String(cmProgId) : null,
    });
  };

  if (Array.isArray(data?.Student)) {
    for (const item of data.Student) upsertStudent(item, { isProgression: false });
  }
  if (Array.isArray(data?.progressionData)) {
    for (const item of data.progressionData) upsertStudent(item, { isProgression: true });
  }

  const students = Array.from(studentMap.values()).map((student) => ({
    ...student,
    perNm:
      student.perNm ||
      (type !== 'parent' ? loginDisplayName : '') ||
      fallbackStudentName ||
      '',
  }));

  let selectedStudent = null;
  if (preferredStudentId) {
    selectedStudent = students.find((s) => s.stuId === String(preferredStudentId)) || null;
    if (!selectedStudent) {
      const available = students.map((s) => s.stuId).join(', ') || 'none';
      throw new CamuError(
        `Configured CAMU_STUDENT_ID "${preferredStudentId}" was not found in account students (${available})`,
        { code: 'STUDENT_NOT_FOUND' },
      );
    }
  } else {
    selectedStudent = students[0] || null;
  }

  return {
    loginId: String(loginDetails._id),
    type,
    inId: loginDetails.InId ? String(loginDetails.InId) : selectedStudent?.inId || null,
    displayName: loginDisplayName,
    students,
    student: selectedStudent,
  };
}

class CamuClient {
  constructor({ baseUrl = 'https://student.camu.in', timeoutMs = 30000, fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('Fetch API is unavailable in this Node.js runtime');
    }
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.cookies = new Map();
    this.session = null;
  }

  hasCookies() {
    return this.cookies.size > 0;
  }

  clearCookies() {
    this.cookies.clear();
  }

  _cookieHeader() {
    if (this.cookies.size === 0) return '';
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  _captureCookies(headers) {
    if (!headers) return;
    let rawCookies = [];
    if (typeof headers.getSetCookie === 'function') {
      rawCookies = headers.getSetCookie();
    } else if (typeof headers.get === 'function') {
      const single = headers.get('set-cookie');
      if (single) {
        rawCookies = single.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/);
      }
    }

    for (const cookieStr of rawCookies) {
      if (typeof cookieStr !== 'string') continue;
      const parts = cookieStr.split(';').map((p) => p.trim());
      const nameValue = parts[0];
      if (!nameValue) continue;
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx <= 0) continue;

      const name = nameValue.slice(0, eqIdx).trim();
      const value = nameValue.slice(eqIdx + 1).trim();
      const attrs = parts.slice(1).map((p) => p.toLowerCase());
      const isMaxAgeZero = attrs.some((a) => /^max-age\s*=\s*0$/.test(a));
      const isExpired = attrs.some((a) => a.startsWith('expires=') && value === '');

      if (isMaxAgeZero || isExpired || value === '') {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  async request(method, path, body = undefined) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      Accept: 'application/json, text/plain, */*',
    };

    const cookieHeader = this._cookieHeader();
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const response = await this.fetchImpl(url, init);
    this._captureCookies(response.headers);

    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { rawText: text };
      }
    }

    if (response.status === 401) {
      throw new CamuSessionExpiredError('Camu session expired or unauthorized (HTTP 401)', {
        details: parsed,
      });
    }

    return {
      status: response.status,
      ok: response.ok,
      body: parsed,
      data: parsed?.output?.data ?? null,
      errors: extractErrors(parsed),
    };
  }

  async login(email, password, opts = {}) {
    if (!email || !password) {
      throw new CamuAuthError('Email and password are required to log in');
    }

    const res = await this.request('POST', '/login/validate', {
      Email: email,
      pwd: password,
      dtype: 'w',
    });

    const data = res.data;
    const code = data?.code || extractErrorCode(res.body);

    if (code === 'INVALID_CRED') {
      const retryHint = data?.retry !== undefined ? ` (retries left: ${data.retry})` : '';
      throw new CamuAuthError(`Invalid Camu credentials${retryHint}`, { code, status: res.status });
    }
    if (code === 'ACC_LOCKED') {
      const unlockHint = data?.unLockTime ? ` until ${data.unLockTime}` : '';
      throw new CamuAuthError(`Camu account is locked${unlockHint}`, { code, status: res.status });
    }
    if (code === 'INCRT_CRD' || code === 'LGN_MTHD_NT_ALWD') {
      throw new CamuAuthError(`Login rejected by Camu (${code})`, { code, status: res.status });
    }
    if (code === 'MFA_REQUIRED' || code === 'MFA_SETUP_REQUIRED') {
      throw new CamuAuthError(`Authenticator MFA required (${code}); non-interactive CLI cannot complete MFA`, {
        code,
        status: res.status,
      });
    }
    if (data?.logindetails?.enblMfa && data?.portalMfa) {
      throw new CamuAuthError('Email/SMS OTP MFA is required by Camu; non-interactive CLI cannot complete OTP', {
        code: 'PORTAL_MFA_REQUIRED',
        status: res.status,
      });
    }

    if (!res.ok || !data?.logindetails?._id) {
      const msg = extractErrorMessage(res.body) || `Login failed (HTTP ${res.status})`;
      throw new CamuAuthError(msg, { code: code || `HTTP_${res.status}`, status: res.status });
    }

    this.session = extractMinimalSession(data, opts);
    return this.session;
  }

  async validateSession() {
    try {
      const res = await this.request('GET', '/api/sessionvalidate');
      return res.ok;
    } catch (err) {
      if (err instanceof CamuSessionExpiredError) {
        return false;
      }
      throw err;
    }
  }

  async logout() {
    try {
      if (this.hasCookies()) {
        await this.request('POST', '/api/logout', {});
      }
    } catch {
      // Logout failure during cleanup must never mask primary workflow errors.
    } finally {
      this.clearCookies();
      this.session = null;
    }
  }

  async fetchGatePassTypes({ inId, stuId } = {}) {
    const res = await this.request('POST', '/api/gatepasses/fetch-gatepasses-types', {
      InId: inId,
      StuID: stuId,
    });
    const list = res.data?.gTypes ?? res.data;
    return Array.isArray(list) ? list : [];
  }

  async listGatePasses(stuId) {
    if (!stuId) {
      throw new CamuError('stuId is required to list gate passes', { code: 'MISSING_STU_ID' });
    }
    const res = await this.request('POST', '/api/Leave/getAllleave/', {
      StuID: stuId,
      isFrmReact: true,
    });

    if (!res.ok) {
      const code = extractErrorCode(res.body) || `HTTP_${res.status}`;
      const msg = extractErrorMessage(res.body) || `Failed to list gate passes (HTTP ${res.status})`;
      throw new CamuError(msg, { code, status: res.status, details: res.body });
    }

    const items = Array.isArray(res.data) ? res.data : [];
    return items
      .filter((item) => item && item.isGatepass === true)
      .map((item) => ({
        id: String(item._id),
        refId: item.refId ? String(item.refId) : null,
        passTy: item.passTy ? String(item.passTy) : null,
        passTyCode: item.passTyCode || null,
        frdt: item.frdt || null,
        todt: item.todt || null,
        date: typeof item.frdt === 'string' && item.frdt.length >= 10 ? item.frdt.slice(0, 10) : null,
        rson: item.rson || '',
        status: item.status || '',
        prntAp: item.prntAp ?? null,
        stfAp: item.stfAp ?? null,
      }));
  }

  async applyGatePass({
    stuId,
    perNm,
    inId,
    loggedInId,
    accountType = null,
    passTy,
    date,
    fromTime,
    toTime,
    reason,
    timezoneOffset = 330,
  }) {
    const payload = {
      PerTy: 'Student',
      PerId: stuId,
      PerNm: perNm,
      InId: inId,
      HstleReq: 'true',
      LvTy: '',
      Rson: '',
      PtAb: '',
      Sson: '',
      FrDt: '',
      ToDt: '',
      periods: [],
      Attachments: [],
      GateOutPass: true,
      passTy,
      loggedInId,
      frdt: formatCampusWallClockZ(date, fromTime),
      todt: formatCampusWallClockZ(date, toTime),
      rson: reason,
      atcmnt: [],
      timezoneOffSet: timezoneOffset,
    };

    if (accountType === 'parent') {
      payload.Type = 'parent';
      payload.stuId = stuId;
    }

    const res = await this.request('POST', '/api/Leave/crtLv', payload);
    const code = extractErrorCode(res.body);
    const rawMsg = extractErrorMessage(res.body);

    if (code === 'ONLY_GATEPASS_CRTD') {
      return {
        outcome: 'created',
        code,
        date,
        frdt: payload.frdt,
        todt: payload.todt,
        message: GATEPASS_ERROR_MESSAGES[code],
      };
    }

    if (code === 'DUP_GATEPASS_EXISTS') {
      return {
        outcome: 'duplicate',
        code,
        date,
        frdt: payload.frdt,
        todt: payload.todt,
        message: GATEPASS_ERROR_MESSAGES[code],
      };
    }

    const finalCode = code || `HTTP_${res.status}`;
    const friendly = GATEPASS_ERROR_MESSAGES[finalCode] || rawMsg || `Gate pass application failed (${finalCode})`;
    return {
      outcome: 'failed',
      code: finalCode,
      date,
      frdt: payload.frdt,
      todt: payload.todt,
      message: friendly,
    };
  }

  async changeGatePassStatus({ passId, action = 'Approve', stuId, parentLoginId }) {
    if (action !== 'Approve' && action !== 'Reject') {
      throw new CamuError(`Invalid gate pass status action "${action}". Must be "Approve" or "Reject"`);
    }

    const res = await this.request('POST', '/api/gatepasses/change-gatepasses-status', {
      id: passId,
      roll: 'parent',
      action,
      PerId: stuId,
      loggedInId: parentLoginId,
    });

    const code = extractErrorCode(res.body);
    const rawMsg = extractErrorMessage(res.body);

    if (code === 'STATUS_UPDTD_SUCC') {
      return {
        outcome: action === 'Approve' ? 'approved' : 'rejected',
        code,
        passId,
        message: APPROVAL_ERROR_MESSAGES[code],
      };
    }

    if (code === 'DUPLICATE_STATUS') {
      return {
        outcome: 'already_set',
        code,
        passId,
        message: APPROVAL_ERROR_MESSAGES[code],
      };
    }

    const finalCode = code || `HTTP_${res.status}`;
    const friendly = APPROVAL_ERROR_MESSAGES[finalCode] || rawMsg || `Status update failed (${finalCode})`;
    return {
      outcome: 'failed',
      code: finalCode,
      passId,
      message: friendly,
    };
  }

  async cancelGatePass({ passId }) {
    if (!passId) {
      return {
        outcome: 'failed',
        passId: null,
        code: 'MISSING_PASS_ID',
        message: 'passId is required to cancel a gate pass',
      };
    }

    const res = await this.request(
      'GET',
      `/api/gatepasses/cancelstatus/${encodeURIComponent(passId)}`,
    );

    const code = extractErrorCode(res.body);
    const rawMsg = extractErrorMessage(res.body);

    if (code === 'ALRDY_CHK') {
      return {
        outcome: 'failed',
        passId,
        code: 'ALRDY_CHK',
        message: 'Gate pass cannot be cancelled after check-in/check-out',
      };
    }

    if (code === 'CNCL' || (res.ok && res.errors.length === 0 && !code)) {
      return {
        outcome: 'cancelled',
        passId,
        code: code || 'CNCL',
        message: 'Gate pass cancelled',
      };
    }

    return {
      outcome: 'failed',
      passId,
      code: code || `HTTP_${res.status}`,
      message: rawMsg || `Failed to cancel gate pass (HTTP ${res.status})`,
    };
  }
}

module.exports = {
  APPROVAL_ERROR_MESSAGES,
  CamuAuthError,
  CamuClient,
  CamuError,
  CamuSessionExpiredError,
  GATEPASS_ERROR_MESSAGES,
  extractErrorCode,
  extractErrorMessage,
  extractMinimalSession,
};
