'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseReminderInput, detectImplicitTask, parseSummaryArgs } = require('../backend/lib/cskh/scheduleParser');
const { CskhRuntime } = require('../backend/lib/cskh/runtime');
const model = require('../backend/lib/cskh/model');
const memory = require('../backend/lib/cskh/memory');

test('parseReminderInput handles Vietnamese relative, clock, tomorrow and explicit date formats', () => {
  // Fixed reference: 2026-12-29 10:00:00 local time
  const base = new Date(2026, 11, 29, 10, 0, 0, 0).getTime();

  const r1 = parseReminderInput('30p kiểm tra đơn ship chỗ Dung', base);
  assert.ok(r1);
  assert.equal(r1.dueAt, base + 30 * 60_000);
  assert.equal(r1.title, 'kiểm tra đơn ship chỗ Dung');

  const r2 = parseReminderInput('2h nữa gọi lại khách N85', base);
  assert.ok(r2);
  assert.equal(r2.dueAt, base + 2 * 3600_000);
  assert.equal(r2.title, 'gọi lại khách N85');

  const r3 = parseReminderInput('15:00 gửi bảng giá gối cổ cho chị Hiền', base);
  assert.ok(r3);
  assert.equal(new Date(r3.dueAt).getHours(), 15);
  assert.equal(new Date(r3.dueAt).getDate(), 29);
  assert.equal(r3.title, 'gửi bảng giá gối cổ cho chị Hiền');

  // Past hour today (09:00 when now is 10:00) rolls over to tomorrow 09:00
  const r4 = parseReminderInput('9h họp duyệt kịch bản', base);
  assert.ok(r4);
  assert.equal(new Date(r4.dueAt).getDate(), 30);
  assert.equal(new Date(r4.dueAt).getHours(), 9);

  const r5 = parseReminderInput('chiều mai 3h30 quay video DOCTORLOAN', base);
  assert.ok(r5);
  assert.equal(new Date(r5.dueAt).getDate(), 30);
  assert.equal(new Date(r5.dueAt).getHours(), 15);
  assert.equal(new Date(r5.dueAt).getMinutes(), 30);

  const r6 = parseReminderInput('31/12 10:15 đối soát thuế GTGT', base);
  assert.ok(r6);
  assert.equal(new Date(r6.dueAt).getMonth(), 11);
  assert.equal(new Date(r6.dueAt).getDate(), 31);
  assert.equal(new Date(r6.dueAt).getHours(), 10);
  assert.equal(new Date(r6.dueAt).getMinutes(), 15);

  const r7 = parseReminderInput('10h tối nay hẹn em Hiền', base);
  assert.ok(r7);
  assert.equal(new Date(r7.dueAt).getHours(), 22);
  assert.equal(r7.title, 'hẹn em Hiền');
});

test('detectImplicitTask catches actionable requests and ignores plain questions or commands', () => {
  assert.equal(
    detectImplicitTask({ text: 'Chiều em cho ship bộ gối từ chỗ Dung về anh cầm cho em nhé' }),
    'Chiều em cho ship bộ gối từ chỗ Dung về anh cầm cho em nhé',
  );
  assert.equal(
    detectImplicitTask({ text: 'Sáng mai làm giúp chị 2 video gối cổ N85' }),
    'Sáng mai làm giúp chị 2 video gối cổ N85',
  );
  assert.equal(detectImplicitTask({ text: 'Gối cổ N85 giá bao nhiêu?' }), null);
  assert.equal(detectImplicitTask({ text: '/hoi gửi bảng giá nhé' }), null);
  assert.equal(detectImplicitTask({ text: 'Vâng ạ' }), null);
});

test('parseSummaryArgs parses hours, message counts and today', () => {
  const now = new Date(2026, 11, 29, 14, 0, 0).getTime();
  assert.equal(parseSummaryArgs('', now).limit, 40);
  assert.equal(parseSummaryArgs('2h', now).sinceMs, now - 2 * 3600_000);
  assert.equal(parseSummaryArgs('80', now).limit, 80);
  assert.ok(parseSummaryArgs('hôm nay', now).sinceMs > 0);
});

test('/nho, /nhac (Zalo native reminder + ERP calendar sync), /tomtat and implicit task promotion work end-to-end', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zagi-v050-'));
  const store = new Map();
  const calls = [];
  const baseNow = new Date(2026, 11, 29, 10, 0, 0, 0).getTime();

  const fakeZagi = {
    storage: {
      get: async k => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v); },
    },
    events: { on: () => () => {} },
    system: { info: async () => ({ language: 'vi' }) },
    call: async (op, params) => {
      calls.push({ op, params });
      if (op === 'createReminder') return { reminderId: 'zalo_rem_99' };
      if (op === 'createErpCalendarEvent') return { id: 'cal_1' };
      if (op === 'createErpTask') return { id: 'task_1', title: params.title };
      if (op === 'sendMessage') return { sent: [{ msg_id: `m_${calls.length}` }] };
      if (op === 'listMessages') {
        return [
          { msg_id: '1', sender_id: 'u2', sender_name: 'Chị Hiền', text: 'Chiều cầm giúp em bộ gối chỗ Dung nhé', timestamp: baseNow - 600_000 },
          { msg_id: '2', sender_id: 'u1', sender_name: 'Anh Kim', text: 'Ok chiều anh qua lấy rồi tối quay video N85', timestamp: baseNow - 300_000 },
        ];
      }
      return {};
    },
  };

  const fakeEngine = {
    log() {},
    notify() {},
    now: () => baseNow,
    providers: {
      antigravity: {
        run: async () => ({ text: '1) Nội dung chính: Nhờ nhận bộ gối chỗ Dung và tối quay video N85.\n2) Đầu việc: Anh Kim nhận gối & quay video.' }),
      },
    },
    runExternalTurn: async (_meta, fn) => fn(new AbortController().signal, () => {}, 'turn_1'),
  };

  const rt = new CskhRuntime({ engine: fakeEngine, zagi: fakeZagi, dataDir: tmp, now: () => baseNow, timers: false });
  await rt.init();

  let anti = model.normalizeAssistant({
    id: 'anti',
    name: 'Anti',
    connection: 'antigravity',
    task: { erpProjectId: 'proj_doctorloan' },
  }, baseNow);
  anti.selfTest = { at: baseNow, passed: true, configHash: model.configHash(anti) };
  rt.assistants = [anti];

  const binding = model.normalizeGroup({
    id: 'g_hien01',
    channel: 'zalo',
    accountId: 'acc_1',
    threadId: 'th_hien',
    conversationType: 'user',
    name: 'Vợ yêu Lê Thị Thu Hiền',
    assistantId: 'anti',
    trigger: 'mention',
    mentionName: '@anti',
    everyoneCanCall: true,
    groupType: 'internal',
  });
  rt.groups = [binding];
  rt.convSessions[binding.id] = { sessionId: 'agy:11111111-1111-1111-1111-111111111111', at: baseNow, turns: 2, configHash: model.configHash(anti) };

  try {
    // 1. Implicit task captured even when message does NOT mention @anti in mention mode!
    await rt.onEvent({
      type: 'message.received',
      account_id: 'acc_1',
      data: {
        message: {
          msg_id: 'msg_implicit_1',
          thread_id: 'th_hien',
          sender_id: 'th_hien',
          sender_name: 'Chị Hiền',
          text: 'Chiều anh cầm giúp em bộ gối chỗ Dung về nhé',
          timestamp: baseNow,
        },
      },
    });
    assert.equal(rt.suggestedTasks.length, 1);
    const promoted = await rt.acceptSuggestedTask(rt.suggestedTasks[0].id);
    assert.equal(promoted.ok, true);
    assert.equal(rt.suggestedTasks.length, 0);
    const erpCall = calls.find(c => c.op === 'createErpTask');
    assert.ok(erpCall && erpCall.params.project_id === 'proj_doctorloan');

    // 2. /nho teaches permanent knowledge immediately & resets active session
    await rt.command('nho', 'Gối cổ N85 giá mới 2027 là 1.350.000đ', {
      binding, assistant: anti, role: 'owner', m: { msg_id: 'm10', sender_id: 'acc_1', is_self: true },
    });
    assert.equal(memory.hasKnowledge(tmp, 'anti', 'Gối cổ N85 giá mới 2027 là 1.350.000đ'), true);
    assert.equal(rt.convSessions[binding.id].sessionId, null);

    // 3. /nhac syncs directly to Zalo native createReminder AND Zagi ERP Calendar
    await rt.command('nhac', '15:00 gửi bảng giá gối cổ cho chị Hiền', {
      binding, assistant: anti, role: 'owner', m: { msg_id: 'm11', sender_id: 'acc_1', is_self: true },
    });
    const zaloRem = calls.find(c => c.op === 'createReminder');
    assert.ok(zaloRem, 'called Zalo native createReminder');
    assert.equal(zaloRem.params.threadId, 'th_hien');
    assert.equal(zaloRem.params.title, 'gửi bảng giá gối cổ cho chị Hiền');
    const calEv = calls.find(c => c.op === 'createErpCalendarEvent');
    assert.ok(calEv, 'called Zagi ERP createErpCalendarEvent');
    assert.equal(rt.reminders.length, 1);
    assert.equal(rt.reminders[0].zaloSynced, true);
    assert.equal(rt.reminders[0].taskSynced, true);

    // 4. /tomtat summarizes recent messages and posts into chat
    await rt.command('tomtat', '2h', {
      binding, assistant: anti, role: 'owner', m: { msg_id: 'm12', sender_id: 'acc_1', is_self: true },
    });
    const summarySend = [...calls].reverse().find(c => c.op === 'sendMessage');
    assert.ok(summarySend && /Tóm tắt 2 tin/.test(summarySend.params.text));
    assert.match(summarySend.params.text, /bộ gối chỗ Dung/);

    // 5. Direction A (Chat -> ERP + Zalo): Replying "xong" to reminder confirmation completes ERP task & removes pending Zalo reminder
    const rem1 = rt.reminders[0];
    assert.ok(rem1.replyMsgIds.length > 0);
    await rt.onEvent({
      type: 'message.sent',
      account_id: 'acc_1',
      data: {
        message: {
          msg_id: 'm_done_reply',
          thread_id: 'th_hien',
          sender_id: 'acc_1',
          is_self: true,
          reply_to_id: rem1.replyMsgIds[0],
          text: 'xong',
          timestamp: baseNow + 1000,
        },
      },
    });
    assert.equal(rem1.completed, true);
    assert.ok(calls.some(c => c.op === 'setErpTaskStatus' && c.params.status === 'done'));
    assert.ok(calls.some(c => c.op === 'deleteReminder' && c.params.reminderId === 'zalo_rem_99'));
    assert.ok(calls.some(c => c.op === 'updateErpCalendarEvent' && /^✅/.test(c.params.title)));

    // 6. Direction B (ERP Kanban -> Zalo + Chat): Marking task 'done' on ERP syncs back via syncErpReminderStatus()
    await rt.command('nhac', '16:00 họp nhóm review video', {
      binding, assistant: anti, role: 'owner', m: { msg_id: 'm13', sender_id: 'acc_1', is_self: true },
    });
    const rem2 = rt.reminders.find(r => r.title === 'họp nhóm review video');
    assert.ok(rem2 && !rem2.completed);
    // Simulate user dragging task to Done on ERP Kanban
    const origCall = fakeZagi.call;
    fakeZagi.call = async (op, params) => {
      if (op === 'getErpTask' && params.id === rem2.erpTaskId) return { id: rem2.erpTaskId, status: 'done' };
      return origCall(op, params);
    };
    const delCountBefore = calls.filter(c => c.op === 'deleteReminder').length;
    await rt.syncErpReminderStatus();
    assert.equal(rem2.completed, true);
    assert.equal(calls.filter(c => c.op === 'deleteReminder').length, delCountBefore + 1);
  } finally {
    rt.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
