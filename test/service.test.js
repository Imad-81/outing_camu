'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { CamuAuthError } = require('../src/camu-client');
const { main, parseCliArgs } = require('../src/cli');
const { DEFAULT_PASS_CODE, loadConfig, WOXSEN_WEEKEND_PASS_ID } = require('../src/config');
const { isPendingParentApproval, OutingService } = require('../src/service');

function createMockCamuServer({
  gTypes = [],
  initialPasses = [],
  duplicateDates = new Set(),
  alreadyApprovedIds = new Set(),
} = {}) {
  const passes = initialPasses.map((p) => ({ ...p }));
  const requests = [];
  let seq = 1;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, url: req.url, cookie: req.headers.cookie || '', body });

    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };

    if (req.url === '/login/validate') {
      if (body.Email === 'student@woxsen.edu.in') {
        return send(
          200,
          {
            output: {
              data: {
                logindetails: {
                  _id: 'stu-login',
                  Type: 'student',
                  InId: 'inst-1',
                  FNa: 'Imad',
                  LNa: 'Shaik',
                },
                progressionData: [
                  { _id: 'prog-1', StuID: 'stu-1', InId: 'inst-1', FNa: 'Imad', LNa: 'Shaik' },
                ],
              },
            },
          },
          { 'Set-Cookie': 'sid=STUDENT_SID; Path=/' },
        );
      }
      return send(
        200,
        {
          output: {
            data: {
              logindetails: {
                _id: 'par-login',
                Type: 'parent',
                InId: 'inst-1',
                FNa: 'Parent',
                LNa: 'Shaik',
              },
              Student: [{ _id: 'stu-1', InId: 'inst-1', FNa: 'Imad', LNa: 'Shaik' }],
            },
          },
        },
        { 'Set-Cookie': 'sid=PARENT_SID; Path=/' },
      );
    }

    if (req.url === '/api/sessionvalidate') {
      return send(200, { output: { data: { valid: true } } });
    }

    if (req.url === '/api/logout') {
      return send(200, { output: { data: {} } });
    }

    if (req.url === '/api/gatepasses/fetch-gatepasses-types') {
      return send(200, { output: { data: { gTypes } } });
    }

    if (req.url === '/api/Leave/getAllleave/') {
      return send(200, { output: { data: passes } });
    }

    if (req.url === '/api/Leave/crtLv') {
      if (/^[0-9a-f]{24}$/i.test(String(body.passTy || ''))) {
        return send(200, { output: { data: { code: 'PASSTY_NOT_FOUND' } } });
      }
      if (body.Type !== 'parent' || body.stuId !== 'stu-1') {
        return send(400, { output: { errors: [{ msg: 'Missing parent Type or stuId' }] } });
      }
      const date = body.frdt.slice(0, 10);
      if (duplicateDates.has(date)) {
        return send(200, { output: { data: { code: 'DUP_GATEPASS_EXISTS' } } });
      }
      const id = `gp-new-${seq++}`;
      passes.push({
        _id: id,
        isGatepass: true,
        passTy: WOXSEN_WEEKEND_PASS_ID,
        passTyCode: body.passTy,
        frdt: body.frdt,
        todt: body.todt,
        rson: body.rson,
        status: 'SUB',
        prntAp: null,
        stfAp: null,
      });
      return send(200, { output: { data: { code: 'ONLY_GATEPASS_CRTD' } } });
    }

    if (req.url === '/api/gatepasses/change-gatepasses-status') {
      if (alreadyApprovedIds.has(body.id)) {
        return send(200, { output: { data: { code: 'DUPLICATE_STATUS' } } });
      }
      const pass = passes.find((p) => p._id === body.id);
      if (pass) {
        pass.prntAp = body.action === 'Approve' ? 'Approved' : 'Rejected';
        if (body.action === 'Reject') pass.status = 'REJ';
      }
      return send(200, { output: { data: { code: 'STATUS_UPDTD_SUCC' } } });
    }

    if (req.url.startsWith('/api/gatepasses/cancelstatus/')) {
      const id = req.url.split('/').pop();
      const pass = passes.find((p) => p._id === id);
      if (pass) pass.status = 'CNCL';
      return send(200, { output: { data: { code: 'CNCL' } } });
    }

    return send(404, {});
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        passes,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('isPendingParentApproval accurately evaluates status and prntAp', () => {
  assert.equal(isPendingParentApproval({ status: 'SUB', prntAp: null }), true);
  assert.equal(isPendingParentApproval({ status: 'SUB', prntAp: 'Pending' }), true);
  assert.equal(isPendingParentApproval({ status: 'SUB', prntAp: 'Approved' }), false);
  assert.equal(isPendingParentApproval({ status: 'SUB', prntAp: true }), false);
  assert.equal(isPendingParentApproval({ status: 'APPRVD', prntAp: null }), false);
  assert.equal(isPendingParentApproval({ status: 'CNCL', prntAp: null }), false);
});

test('OutingService parent-only run applies & approves all 7 days with single session and handles idempotency', async () => {
  const mock = await createMockCamuServer({
    initialPasses: [
      {
        _id: 'gp-existing-dup',
        isGatepass: true,
        passTy: WOXSEN_WEEKEND_PASS_ID,
        passTyCode: 'HIST_WEEKEND_PASS',
        frdt: '2026-12-21T06:00:00Z',
        todt: '2026-12-21T21:00:00Z',
        rson: 'Outing',
        status: 'SUB',
        prntAp: null,
      },
    ],
    duplicateDates: new Set(['2026-12-21']),
    alreadyApprovedIds: new Set(['gp-existing-dup']),
  });

  try {
    const config = loadConfig({
      CAMU_BASE_URL: mock.baseUrl,
      CAMU_PARENT_EMAIL: 'parent@gmail.com',
      CAMU_PARENT_PASSWORD: 'pw2',
      CAMU_REQUEST_DELAY_MS: '0',
    });

    assert.equal(config.defaultStartDay, 'monday');
    assert.equal(config.defaultEndDay, 'sunday');

    const service = new OutingService({ config });
    const weekDates = [
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
      '2026-12-27',
    ];
    const result = await service.run({
      dates: weekDates,
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'parent');
    assert.equal(result.apply.passTypeId, 'HIST_WEEKEND_PASS');
    assert.equal(result.apply.passTypeSource, 'history');
    assert.equal(result.apply.summary.duplicate, 1);
    assert.equal(result.apply.summary.created, 6);
    assert.equal(result.approve.summary.already_set, 1);
    assert.equal(result.approve.summary.updated, 6);

    const crtCalls = mock.requests.filter((r) => r.url === '/api/Leave/crtLv');
    const appCalls = mock.requests.filter((r) => r.url === '/api/gatepasses/change-gatepasses-status');
    const logoutCalls = mock.requests.filter((r) => r.url === '/api/logout');

    assert.equal(crtCalls.length, 7);
    assert.ok(crtCalls.every((c) => c.cookie === 'sid=PARENT_SID'));
    assert.equal(appCalls.length, 7);
    assert.ok(appCalls.every((c) => c.cookie === 'sid=PARENT_SID'));
    assert.equal(logoutCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test('OutingService supports CAMU_EMAIL fallback, passTy API -> history -> default fallback, and ObjectId mapping', async () => {
  const mockApi = await createMockCamuServer({
    gTypes: [{ _id: WOXSEN_WEEKEND_PASS_ID, passCd: 'WEEK_END_PASS', isStuNVsb: false }],
  });

  try {
    const config = loadConfig({
      CAMU_BASE_URL: mockApi.baseUrl,
      CAMU_EMAIL: 'parent@gmail.com',
      CAMU_PASSWORD: 'pw2',
      CAMU_REQUEST_DELAY_MS: '0',
    });
    const service = new OutingService({ config });
    const result = await service.run({
      dates: ['2026-12-20'],
      fromTime: '06:00',
      toTime: '21:00',
      reason: 'Outing',
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'parent');
    assert.equal(result.apply.passTypeId, 'WEEK_END_PASS');
    assert.equal(result.apply.passTypeSource, 'api');
    assert.equal(result.approve.summary.updated, 1);

    const mappedConfig = loadConfig({
      CAMU_BASE_URL: mockApi.baseUrl,
      CAMU_PARENT_EMAIL: 'parent@gmail.com',
      CAMU_PARENT_PASSWORD: 'pw2',
      CAMU_PASS_TYPE_ID: WOXSEN_WEEKEND_PASS_ID,
      CAMU_REQUEST_DELAY_MS: '0',
    });
    const mappedService = new OutingService({ config: mappedConfig });
    const mappedResult = await mappedService.apply({ dates: ['2026-12-21'] });
    assert.equal(mappedResult.ok, true);
    assert.equal(mappedResult.passTypeId, 'WEEK_END_PASS');
    assert.equal(mappedResult.passTypeSource, 'configured-mapped');
  } finally {
    await mockApi.close();
  }

  const mockDefault = await createMockCamuServer({ gTypes: [], initialPasses: [] });
  try {
    const config = loadConfig({
      CAMU_BASE_URL: mockDefault.baseUrl,
      CAMU_PARENT_EMAIL: 'parent@gmail.com',
      CAMU_PARENT_PASSWORD: 'pw2',
      CAMU_REQUEST_DELAY_MS: '0',
    });
    const service = new OutingService({ config });
    const result = await service.apply({ dates: ['2026-12-20'] });
    assert.equal(result.ok, true);
    assert.equal(result.passTypeId, DEFAULT_PASS_CODE);
    assert.equal(result.passTypeSource, 'default');
  } finally {
    await mockDefault.close();
  }
});

test('OutingService rejects non-parent login, supports whoami/cancel, and dry-run makes zero HTTP calls', async () => {
  const mock = await createMockCamuServer({
    initialPasses: [
      {
        _id: 'gp-cancel-1',
        refId: 'ref-cancel-1',
        isGatepass: true,
        passTy: WOXSEN_WEEKEND_PASS_ID,
        passTyCode: 'WEEK_END_PASS',
        frdt: '2026-12-20T06:00:00Z',
        todt: '2026-12-20T21:00:00Z',
        rson: 'Outing',
        status: 'SUB',
      },
    ],
  });

  try {
    const badConfig = loadConfig({
      CAMU_BASE_URL: mock.baseUrl,
      CAMU_PARENT_EMAIL: 'student@woxsen.edu.in',
      CAMU_PARENT_PASSWORD: 'pw1',
      CAMU_REQUEST_DELAY_MS: '0',
    });
    const badService = new OutingService({ config: badConfig });
    await assert.rejects(
      () => badService.run({ dates: ['2026-12-20'] }),
      (err) => err instanceof CamuAuthError && err.code === 'NOT_PARENT_ACCOUNT',
    );

    const parentConfig = loadConfig({
      CAMU_BASE_URL: mock.baseUrl,
      CAMU_PARENT_EMAIL: 'parent@gmail.com',
      CAMU_PARENT_PASSWORD: 'pw2',
      CAMU_REQUEST_DELAY_MS: '0',
    });
    const service = new OutingService({ config: parentConfig });

    const reqCountBeforeDryRun = mock.requests.length;
    const dry = await service.run({ dates: ['2026-12-20'], dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(mock.requests.length, reqCountBeforeDryRun);

    const who = await service.whoami();
    assert.equal(who.ok, true);
    assert.equal(who.mode, 'parent');
    assert.equal(who.accounts[0].role, 'parent');
    assert.equal(who.accounts[0].sessionValid, true);

    const cancelRes = await service.cancel({ dates: ['2026-12-20'] });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.summary.cancelled, 1);
    assert.equal(mock.passes[0].status, 'CNCL');
  } finally {
    await mock.close();
  }
});

test('CLI parseCliArgs and date command support single-date apply+approve testing', async () => {
  const parsed = parseCliArgs(['date', '2026-12-20', '--dry-run', '--json']);
  assert.equal(parsed.command, 'date');
  assert.deepEqual(parsed.positionals, ['2026-12-20']);
  assert.equal(parsed.flags.dryRun, true);
  assert.equal(parsed.flags.json, true);

  await assert.rejects(
    () => main(['date']),
    /Usage: node src\/cli\.js date <YYYY-MM-DD>/,
  );

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const exitCode = await main([
      'date',
      '2026-12-20',
      '--from',
      '06:00',
      '--to',
      '21:00',
      '--dry-run',
      '--json',
    ]);
    assert.equal(exitCode, 0);
  } finally {
    console.log = origLog;
  }

  const out = JSON.parse(logs.join('\n'));
  assert.equal(out.dryRun, true);
  assert.equal(out.ok, true);
  assert.equal(out.apply.items.length, 1);
  assert.equal(out.apply.items[0].date, '2026-12-20');
  assert.equal(out.apply.items[0].frdt, '2026-12-20T06:00:00Z');
  assert.equal(out.apply.items[0].todt, '2026-12-20T21:00:00Z');
  assert.deepEqual(out.approve.scope.dates, ['2026-12-20']);
});
