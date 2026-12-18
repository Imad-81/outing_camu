'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  CamuAuthError,
  CamuClient,
  CamuSessionExpiredError,
} = require('../src/camu-client');

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody = null;
      if (rawBody) {
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          jsonBody = rawBody;
        }
      }
      await handler(req, res, jsonBody);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

test('CamuClient keeps cookie jars isolated across instances and strips PII from session', async () => {
  const seenCookies = [];
  const server = await startMockServer((req, res, body) => {
    if (req.url === '/login/validate') {
      if (body.Email === 'student@woxsen.edu.in') {
        return sendJson(
          res,
          200,
          {
            output: {
              data: {
                logindetails: {
                  _id: 'stu-login-1',
                  Type: 'student',
                  InId: 'inst-1',
                  FNa: 'Imad',
                  LNa: 'Shaik',
                  aadhaarNo: '1234-5678-9012',
                  fatherPhone: '9999999999',
                  address: 'Secret Home Address',
                },
                progressionData: [
                  {
                    _id: 'prog-1',
                    StuID: 'stu-1',
                    InId: 'inst-1',
                    FNa: 'Imad',
                    LNa: 'Shaik',
                  },
                ],
              },
            },
          },
          { 'Set-Cookie': 'connect.sid=STU_COOKIE; Path=/; HttpOnly' },
        );
      }
      return sendJson(
        res,
        200,
        {
          output: {
            data: {
              logindetails: {
                _id: 'par-login-1',
                Type: 'parent',
                InId: 'inst-1',
                FNa: 'Parent',
                LNa: 'Shaik',
              },
              Student: [
                {
                  _id: 'stu-1',
                  InId: 'inst-1',
                  FNa: 'Imad',
                  LNa: 'Shaik',
                },
              ],
            },
          },
        },
        { 'Set-Cookie': 'connect.sid=PAR_COOKIE; Path=/; HttpOnly' },
      );
    }

    if (req.url === '/api/sessionvalidate') {
      seenCookies.push(req.headers.cookie);
      return sendJson(res, 200, { output: { data: { valid: true } } });
    }

    if (req.url === '/api/logout') {
      return sendJson(res, 200, { output: { data: {} } });
    }

    return sendJson(res, 404, {});
  });

  try {
    const studentClient = new CamuClient({ baseUrl: server.baseUrl });
    const parentClient = new CamuClient({ baseUrl: server.baseUrl });

    const stuSession = await studentClient.login('student@woxsen.edu.in', 'pw');
    const parSession = await parentClient.login('parent@gmail.com', 'pw');

    assert.equal(stuSession.loginId, 'stu-login-1');
    assert.equal(parSession.loginId, 'par-login-1');
    assert.equal(stuSession.aadhaarNo, undefined);
    assert.equal(stuSession.fatherPhone, undefined);
    assert.equal(stuSession.address, undefined);
    assert.equal(JSON.stringify(stuSession).includes('Secret Home Address'), false);
    assert.equal(JSON.stringify(stuSession).includes('1234-5678-9012'), false);

    assert.equal(await studentClient.validateSession(), true);
    assert.equal(await parentClient.validateSession(), true);
    assert.deepEqual(seenCookies, ['connect.sid=STU_COOKIE', 'connect.sid=PAR_COOKIE']);

    await studentClient.logout();
    await parentClient.logout();
  } finally {
    await server.close();
  }
});

test('CamuClient never retries auth failures and handles login error codes + 401', async () => {
  let loginAttempts = 0;
  let mode = 'INVALID_CRED';

  const server = await startMockServer((req, res) => {
    if (req.url === '/login/validate') {
      loginAttempts += 1;
      if (mode === 'INVALID_CRED') {
        return sendJson(res, 200, { output: { data: { code: 'INVALID_CRED', retry: 2 } } });
      }
      if (mode === 'ACC_LOCKED') {
        return sendJson(res, 200, { output: { data: { code: 'ACC_LOCKED', unLockTime: '15:45' } } });
      }
      if (mode === 'MFA_REQUIRED') {
        return sendJson(res, 200, { output: { data: { code: 'MFA_REQUIRED' } } });
      }
      if (mode === 'PORTAL_MFA') {
        return sendJson(res, 200, {
          output: { data: { logindetails: { _id: 'u1', enblMfa: true }, portalMfa: true } },
        });
      }
    }

    if (req.url === '/api/sessionvalidate') {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    return sendJson(res, 404, {});
  });

  try {
    const client = new CamuClient({ baseUrl: server.baseUrl });

    await assert.rejects(
      () => client.login('a@b.com', 'wrong'),
      (err) => err instanceof CamuAuthError && err.code === 'INVALID_CRED' && /retries left: 2/.test(err.message),
    );
    assert.equal(loginAttempts, 1);

    mode = 'ACC_LOCKED';
    await assert.rejects(
      () => client.login('a@b.com', 'wrong'),
      (err) => err instanceof CamuAuthError && err.code === 'ACC_LOCKED' && /15:45/.test(err.message),
    );

    mode = 'MFA_REQUIRED';
    await assert.rejects(
      () => client.login('a@b.com', 'pw'),
      (err) => err instanceof CamuAuthError && err.code === 'MFA_REQUIRED',
    );

    mode = 'PORTAL_MFA';
    await assert.rejects(
      () => client.login('a@b.com', 'pw'),
      (err) => err instanceof CamuAuthError && err.code === 'PORTAL_MFA_REQUIRED',
    );

    await assert.rejects(
      () => client.request('GET', '/api/sessionvalidate'),
      (err) => err instanceof CamuSessionExpiredError && err.status === 401,
    );
  } finally {
    await server.close();
  }
});

test('CamuClient sends exact gate pass payloads and maps response codes accurately', async () => {
  const requests = [];
  let applyCall = 0;
  let statusCall = 0;
  let cancelCall = 0;

  const server = await startMockServer((req, res, body) => {
    requests.push({ method: req.method, url: req.url, body });

    if (req.url === '/api/Leave/crtLv') {
      applyCall += 1;
      if (applyCall === 1) {
        return sendJson(res, 200, { output: { data: { code: 'ONLY_GATEPASS_CRTD' } } });
      }
      if (applyCall === 2) {
        return sendJson(res, 200, { output: { data: { code: 'DUP_GATEPASS_EXISTS' } } });
      }
      if (applyCall === 3) {
        return sendJson(res, 200, { output: { data: { code: 'PASSTY_NOT_FOUND' } } });
      }
      return sendJson(res, 400, { error: { errors: { code: 'CONFIG_DAYS_CROSSED' } } });
    }

    if (req.url === '/api/gatepasses/change-gatepasses-status') {
      statusCall += 1;
      if (statusCall === 1) {
        return sendJson(res, 200, { output: { data: { code: 'STATUS_UPDTD_SUCC' } } });
      }
      if (statusCall === 2) {
        return sendJson(res, 200, { output: { data: { code: 'DUPLICATE_STATUS' } } });
      }
      return sendJson(res, 200, { output: { data: { code: 'DAYSCHOLAR_STUDENT' } } });
    }

    if (req.url === '/api/Leave/getAllleave/') {
      return sendJson(res, 200, {
        output: {
          data: [
            { _id: 'lv-1', isGatepass: false, LvTy: 'Leave' },
            {
              _id: 'gp-1',
              refId: 'ref-1',
              isGatepass: true,
              passTy: 'pass-1',
              passTyCode: 'WEEK_END_PASS',
              frdt: '2026-12-19T06:00:00Z',
              todt: '2026-12-19T21:00:00Z',
              rson: 'Outing',
              status: 'SUB',
              prntAp: null,
              stfAp: null,
            },
          ],
        },
      });
    }

    if (req.url.startsWith('/api/gatepasses/cancelstatus/')) {
      cancelCall += 1;
      if (cancelCall === 1) {
        return sendJson(res, 200, { output: { data: { code: 'CNCL' } } });
      }
      return sendJson(res, 200, { output: { data: { code: 'ALRDY_CHK' } } });
    }

    return sendJson(res, 404, {});
  });

  try {
    const client = new CamuClient({ baseUrl: server.baseUrl });

    const r1 = await client.applyGatePass({
      stuId: 'stu-1',
      perNm: 'Imad Shaik',
      inId: 'inst-1',
      loggedInId: 'login-1',
      accountType: 'parent',
      passTy: 'WEEK_END_PASS',
      date: '2026-12-19',
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
      timezoneOffset: 330,
    });
    assert.equal(r1.outcome, 'created');
    assert.deepEqual(requests[0].body, {
      PerTy: 'Student',
      PerId: 'stu-1',
      PerNm: 'Imad Shaik',
      InId: 'inst-1',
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
      passTy: 'WEEK_END_PASS',
      loggedInId: 'login-1',
      frdt: '2026-12-19T06:00:00Z',
      todt: '2026-12-19T21:00:00Z',
      rson: 'Outing',
      atcmnt: [],
      timezoneOffSet: 330,
      Type: 'parent',
      stuId: 'stu-1',
    });

    const r2 = await client.applyGatePass({
      stuId: 'stu-1',
      perNm: 'Imad Shaik',
      inId: 'inst-1',
      loggedInId: 'login-1',
      passTy: 'WEEK_END_PASS',
      date: '2026-12-20',
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
    });
    assert.equal(r2.outcome, 'duplicate');

    const rBadPassTy = await client.applyGatePass({
      stuId: 'stu-1',
      perNm: 'Imad Shaik',
      inId: 'inst-1',
      loggedInId: 'login-1',
      passTy: '67495470e9277a2c034e1f31',
      date: '2026-12-24',
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
    });
    assert.equal(rBadPassTy.outcome, 'failed');
    assert.equal(rBadPassTy.code, 'PASSTY_NOT_FOUND');

    const r3 = await client.applyGatePass({
      stuId: 'stu-1',
      perNm: 'Imad Shaik',
      inId: 'inst-1',
      loggedInId: 'login-1',
      passTy: 'WEEK_END_PASS',
      date: '2026-12-25',
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
    });
    assert.equal(r3.outcome, 'failed');
    assert.equal(r3.code, 'CONFIG_DAYS_CROSSED');

    const s1 = await client.changeGatePassStatus({
      passId: 'gp-1',
      action: 'Approve',
      stuId: 'stu-1',
      parentLoginId: 'par-login-1',
    });
    assert.equal(s1.outcome, 'approved');
    assert.deepEqual(requests[4].body, {
      id: 'gp-1',
      roll: 'parent',
      action: 'Approve',
      PerId: 'stu-1',
      loggedInId: 'par-login-1',
    });

    const s2 = await client.changeGatePassStatus({
      passId: 'gp-1',
      action: 'Approve',
      stuId: 'stu-1',
      parentLoginId: 'par-login-1',
    });
    assert.equal(s2.outcome, 'already_set');

    const s3 = await client.changeGatePassStatus({
      passId: 'gp-2',
      action: 'Approve',
      stuId: 'stu-1',
      parentLoginId: 'par-login-1',
    });
    assert.equal(s3.outcome, 'failed');
    assert.equal(s3.code, 'DAYSCHOLAR_STUDENT');

    const listed = await client.listGatePasses('stu-1');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'gp-1');
    assert.equal(listed[0].date, '2026-12-19');
    assert.deepEqual(requests[7].body, { StuID: 'stu-1', isFrmReact: true });

    const cancelled = await client.cancelGatePass({ passId: 'gp-1' });
    assert.equal(cancelled.outcome, 'cancelled');
    assert.equal(cancelled.code, 'CNCL');
    assert.equal(requests[8].method, 'GET');
    assert.equal(requests[8].url, '/api/gatepasses/cancelstatus/gp-1');

    const cancelBlocked = await client.cancelGatePass({ passId: 'gp-2' });
    assert.equal(cancelBlocked.outcome, 'failed');
    assert.equal(cancelBlocked.code, 'ALRDY_CHK');
  } finally {
    await server.close();
  }
});
